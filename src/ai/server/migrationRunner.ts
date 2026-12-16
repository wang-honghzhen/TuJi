import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installContextStorage } from './storageV3';
import { CURRENT_SCHEMA_VERSION, migrateStorageToV4 } from './storageMigrations';

export const DEFAULT_MAX_AUTO_BACKUPS = 8;
/** Only incremental schema backups are pruned; legacy one-time context-v3 reset backups and custom user folders are never evicted. */
const PRUNABLE_SCHEMA_BACKUP_PATTERN = /^schema-v\d+-(\d+)-[0-9a-f]{8}$/i;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function readInstalledSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT body FROM metadata WHERE key='schemaVersion'").get();
  if (!row) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.body));
  } catch {
    throw new Error('数据库 schemaVersion 元数据损坏，无法安全打开，请从自动备份恢复。');
  }
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`数据库 schemaVersion（${String(parsed)}）无效，无法安全打开。`);
  }
  return parsed;
}

/** Deterministic content fingerprint across all persistent SQLite tables (excluding runtime_owner and FTS5 shadow tables). */
export function computeDatabaseFingerprint(db: DatabaseSync): string {
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map(row => row.name);
  const parts: unknown[] = [
    db.prepare("SELECT key,body FROM metadata WHERE key!='runtime_owner' ORDER BY key").all(),
    db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all(),
  ];
  for (const table of tables) {
    if (table === 'metadata' || table === 'records') continue;
    parts.push([table, db.prepare(`SELECT * FROM "${table}"`).all()]);
  }
  return digest(parts);
}

/** Keep at most `maxKeep` verified automatic schema backup folders; never count incomplete folders and never delete legacy context-v3 or custom user folders. */
export function pruneAutomaticBackups(backupsDir: string, maxKeep = DEFAULT_MAX_AUTO_BACKUPS): string[] {
  if (!backupsDir || !existsSync(backupsDir) || !Number.isSafeInteger(maxKeep) || maxKeep < 1) return [];
  const entries: Array<{ name: string; fullPath: string; stamp: number; mtimeMs: number }> = [];
  for (const dirent of readdirSync(backupsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
    const match = PRUNABLE_SCHEMA_BACKUP_PATTERN.exec(dirent.name);
    if (!match) continue;
    const fullPath = path.join(backupsDir, dirent.name);
    // Only count complete verified backups toward retention so failed/incomplete folders can never evict valid snapshots.
    if (!existsSync(path.join(fullPath, 'manifest.json')) || !existsSync(path.join(fullPath, 'previous.sqlite'))) {
      continue;
    }
    let mtimeMs = 0;
    try { mtimeMs = statSync(fullPath).mtimeMs; } catch { /* ignore */ }
    entries.push({ name: dirent.name, fullPath, stamp: Number(match[1]) || 0, mtimeMs });
  }
  entries.sort((a, b) => b.stamp - a.stamp || b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const removed: string[] = [];
  for (const stale of entries.slice(maxKeep)) {
    try {
      rmSync(stale.fullPath, { recursive: true, force: true });
      removed.push(stale.name);
    } catch { /* non-fatal cleanup error */ }
  }
  return removed;
}

export function createVerifiedDatabaseBackup(
  db: DatabaseSync,
  location: string,
  artifactDirectory: string | undefined,
  label: string,
  meta: Record<string, unknown> = {},
): { backupDir: string; backupPath: string; fingerprint: string } {
  const beforeFingerprint = computeDatabaseFingerprint(db);
  const backupsRoot = path.join(path.dirname(location), 'backups');
  const backupDir = path.join(backupsRoot, `${label}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, 'previous.sqlite');
  try {
    db.prepare('VACUUM INTO ?').run(backupPath);
    const verify = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const check = verify.prepare('PRAGMA integrity_check').get();
      if (check?.integrity_check !== 'ok' || computeDatabaseFingerprint(verify) !== beforeFingerprint) {
        throw new Error(`迁移前备份校验失败（${label}），已保留原数据库。`);
      }
    } finally {
      verify.close();
    }
    writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify({
      format: `tuji-migration-backup-${label}`,
      createdAt: new Date().toISOString(),
      database: 'previous.sqlite',
      fingerprint: beforeFingerprint,
      ...(artifactDirectory ? { artifactDirectory: path.resolve(artifactDirectory) } : {}),
      restore: '停止图记；将 previous.sqlite 复制回数据目录中的 qixue.sqlite，删除同名 -wal/-shm，并使用备份前对应的图记版本打开。',
      ...meta,
    }, null, 2));
    return { backupDir, backupPath, fingerprint: beforeFingerprint };
  } catch (cause) {
    try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw cause;
  }
}

export interface SchemaMigrationContext {
  db: DatabaseSync;
  location: string;
  artifactDirectory?: string;
  fromVersion: number;
}

export interface SchemaMigrationStep {
  fromMin: number;
  fromMax: number;
  to: number;
  name: string;
  /** When true, runner handles verified VACUUM INTO backup, fingerprint guard, BEGIN IMMEDIATE/COMMIT/ROLLBACK, and schemaVersion bump. */
  managedBackup?: boolean;
  run(context: SchemaMigrationContext): void | { changed?: boolean; backupPath?: string };
}

export interface RunSchemaMigrationsOptions {
  location: string;
  artifactDirectory?: string;
  currentVersion: number;
  steps: readonly SchemaMigrationStep[];
  onCurrentVersion?: (db: DatabaseSync) => void | { changed?: boolean };
  maxAutoBackups?: number;
}

export interface RunSchemaMigrationsResult {
  fromVersion: number;
  toVersion: number;
  changed: boolean;
  backups: string[];
  appliedSteps: string[];
}

export function runSchemaMigrations(db: DatabaseSync, options: RunSchemaMigrationsOptions): RunSchemaMigrationsResult {
  const installed = readInstalledSchemaVersion(db);
  if (installed > options.currentVersion) {
    throw new Error(
      `数据库格式版本（v${installed}）高于当前应用支持的版本（v${options.currentVersion}），为避免破坏数据已拒绝打开。请升级到最新版本的图记。`,
    );
  }

  let current = installed;
  let changed = false;
  const backups: string[] = [];
  const appliedSteps: string[] = [];

  while (current < options.currentVersion) {
    const step = options.steps.find(item => current >= item.fromMin && current <= item.fromMax && item.to > current);
    if (!step) {
      throw new Error(`找不到从数据格式 v${current} 升级到 v${options.currentVersion} 的安全迁移步骤。`);
    }

    if (step.managedBackup) {
      const hasData = Boolean(
        db.prepare('SELECT 1 FROM records LIMIT 1').get()
        || db.prepare("SELECT 1 FROM metadata WHERE key NOT IN ('runtime_owner','schemaVersion') LIMIT 1").get(),
      );
      const beforeFingerprint = computeDatabaseFingerprint(db);
      if (hasData && options.location !== ':memory:') {
        const backup = createVerifiedDatabaseBackup(
          db,
          options.location,
          options.artifactDirectory,
          `schema-v${step.to}`,
          { fromSchema: current, toSchema: step.to, step: step.name },
        );
        backups.push(backup.backupPath);
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        if (computeDatabaseFingerprint(db) !== beforeFingerprint) {
          throw new Error(`备份后数据库发生变化，已中止迁移步骤 ${step.name}。`);
        }
        const outcome = step.run({
          db,
          location: options.location,
          artifactDirectory: options.artifactDirectory,
          fromVersion: current,
        });
        db.prepare("INSERT INTO metadata(key,body) VALUES('schemaVersion',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
          .run(JSON.stringify(step.to));
        db.exec('COMMIT');
        if (outcome?.changed !== false) changed = true;
      } catch (cause) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw cause;
      }
    } else {
      const outcome = step.run({
        db,
        location: options.location,
        artifactDirectory: options.artifactDirectory,
        fromVersion: current,
      });
      if (outcome?.backupPath) backups.push(outcome.backupPath);
      if (outcome?.changed) changed = true;
      const after = readInstalledSchemaVersion(db);
      if (after !== step.to) {
        throw new Error(`迁移步骤 ${step.name} 完成后 schemaVersion 为 v${after}，预期为 v${step.to}。`);
      }
    }

    appliedSteps.push(step.name);
    current = step.to;
  }

  if (options.onCurrentVersion) {
    const repair = options.onCurrentVersion(db);
    if (repair?.changed) changed = true;
  }

  if (options.location !== ':memory:' && (appliedSteps.length > 0 || backups.length > 0)) {
    pruneAutomaticBackups(path.join(path.dirname(options.location), 'backups'), options.maxAutoBackups ?? DEFAULT_MAX_AUTO_BACKUPS);
  }

  return { fromVersion: installed, toVersion: current, changed, backups, appliedSteps };
}

/**
 * Default sequential migration chain for Tuji's local SQLite store.
 * Future schema upgrades (v4 -> v5 -> ...) append a new `SchemaMigrationStep` with `managedBackup: true`
 * and bump `CURRENT_SCHEMA_VERSION` in `storageMigrations.ts` (and `updater-core.mjs`).
 */
export const DEFAULT_SCHEMA_MIGRATION_STEPS: readonly SchemaMigrationStep[] = [
  {
    fromMin: 0,
    fromMax: 2,
    to: 3,
    name: 'context-storage-v3',
    run: ({ db, location, artifactDirectory }) => installContextStorage(db, location, artifactDirectory),
  },
  {
    fromMin: 3,
    fromMax: 3,
    to: 4,
    name: 'cold-source-storage-v4',
    run: ({ db, location, artifactDirectory }) => migrateStorageToV4(db, location, artifactDirectory),
  },
];

export function runDefaultSchemaMigrations(
  db: DatabaseSync,
  location: string,
  artifactDirectory?: string,
): RunSchemaMigrationsResult {
  return runSchemaMigrations(db, {
    location,
    artifactDirectory,
    currentVersion: CURRENT_SCHEMA_VERSION,
    steps: DEFAULT_SCHEMA_MIGRATION_STEPS,
    onCurrentVersion: database => migrateStorageToV4(database, location, artifactDirectory),
  });
}
