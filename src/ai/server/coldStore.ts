import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Artifact, ArtifactChunk } from '../domain';
import {
  makeVersionKey,
  normalizeTableColumnNames,
  type CanvasSource,
  type ExtractionKind,
  type IngestPhase,
  type SourceCapability,
  type SourceFormat,
  type SourceMetrics,
  type SourceOutline,
  type SourceTableSchema,
  type SourceVersionRecord,
} from '../sources';

export interface StoredTableData {
  schema: SourceTableSchema;
  rows: Array<Array<string | number | boolean | null>>;
}

export interface FtsChunkHit {
  versionKey: string;
  sourceId: string;
  canvasId: string;
  chunkId: string;
  ordinal: number;
  sectionId?: string;
  sectionPath?: string[];
  page?: number;
  start: number;
  end: number;
  extraction: 'native' | 'ocr';
  text: string;
  hash: string;
  score: number;
}

export interface HistoryFtsHit {
  canvasId: string;
  sessionId: string;
  taskId: string;
  recordId: string;
  kind: 'message' | 'progress' | 'tool_call' | 'archived_note';
  snippet: string;
  score: number;
}

export interface ParseJobRecord {
  jobId: string;
  sourceId: string;
  canvasId: string;
  workspaceId: string;
  sessionId: string;
  version: number;
  parseGeneration: number;
  sourceHash: string;
  name: string;
  mimeType: string;
  imagesOnly: boolean;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  idempotencyKey?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Pre-tokenize text for SQLite FTS5 `unicode61` so Chinese 1-char, 2-char, and
 * multi-char queries match accurately with BM25 without requiring the ICU tokenizer.
 */
export function tokenizeForFts(text: string, maxChars = 120_000): string {
  const normalized = (text.length > maxChars ? text.slice(0, maxChars) : text)
    .toLocaleLowerCase()
    .normalize('NFKC');
  const tokens: string[] = [];
  const latin = normalized.match(/[a-z0-9_]+/g);
  if (latin) {
    for (const word of latin) tokens.push(word);
  }
  const hanRuns = normalized.match(/[\p{Script=Han}]+/gu);
  if (hanRuns) {
    for (const run of hanRuns) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i]);
        if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return tokens.join(' ');
}

/** Convert user query into a safe FTS5 MATCH query using the exact same tokenizer. */
export function buildFtsMatchQuery(query: string): string {
  const normalized = query.toLocaleLowerCase().normalize('NFKC').trim();
  if (!normalized) return '';
  const parts: string[] = [];
  for (const word of normalized.match(/[a-z0-9_]+/g) ?? []) {
    parts.push(`"${word.replace(/"/g, '""')}"`);
  }
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      parts.push(`"${chars[0]}"`);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        parts.push(`"${chars[i] + chars[i + 1]}"`);
      }
    }
  }
  const unique = [...new Set(parts)].slice(0, 32);
  return unique.join(' OR ');
}

export function installColdTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_sources (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      folder_path TEXT NOT NULL DEFAULT '/',
      name TEXT NOT NULL,
      current_version INTEGER NOT NULL DEFAULT 1,
      current_parse_generation INTEGER NOT NULL DEFAULT 0,
      max_parse_generation INTEGER NOT NULL DEFAULT 0,
      current_version_key TEXT NOT NULL,
      lifecycle TEXT NOT NULL DEFAULT 'active',
      temporary INTEGER NOT NULL DEFAULT 0,
      workspace_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_canvas_sources_canvas ON canvas_sources(canvas_id, lifecycle);

    CREATE TABLE IF NOT EXISTS source_versions (
      version_key TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      canvas_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      parse_generation INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      format TEXT NOT NULL,
      size INTEGER NOT NULL,
      ingest_phase TEXT NOT NULL,
      status TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      brief TEXT,
      visual_state TEXT,
      width INTEGER,
      height INTEGER,
      first_frame_only INTEGER,
      pages INTEGER,
      ocr_pages_json TEXT,
      failed_pages_json TEXT,
      error TEXT,
      encoding TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(source_id, version, parse_generation)
    );
    CREATE INDEX IF NOT EXISTS idx_source_versions_source ON source_versions(source_id, version, parse_generation);
    CREATE INDEX IF NOT EXISTS idx_source_versions_hash ON source_versions(source_hash);

    CREATE TABLE IF NOT EXISTS source_outlines (
      version_key TEXT PRIMARY KEY,
      outline_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_chunks (
      version_key TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      section_id TEXT,
      section_path_json TEXT,
      page INTEGER,
      start_off INTEGER NOT NULL,
      end_off INTEGER NOT NULL,
      extraction TEXT NOT NULL DEFAULT 'native',
      text TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY(version_key, chunk_id)
    );
    CREATE INDEX IF NOT EXISTS idx_source_chunks_ord ON source_chunks(version_key, ordinal);
    CREATE INDEX IF NOT EXISTS idx_source_chunks_page ON source_chunks(version_key, page);
    CREATE INDEX IF NOT EXISTS idx_source_chunks_sec ON source_chunks(version_key, section_id);

    CREATE TABLE IF NOT EXISTS source_tables (
      version_key TEXT NOT NULL,
      sheet_name TEXT NOT NULL,
      schema_json TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      PRIMARY KEY(version_key, sheet_name)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS source_chunks_fts USING fts5(
      version_key UNINDEXED,
      source_id UNINDEXED,
      canvas_id UNINDEXED,
      chunk_id UNINDEXED,
      section_path,
      tokens_text,
      tokenize='unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS history_records_fts USING fts5(
      canvas_id UNINDEXED,
      session_id UNINDEXED,
      task_id UNINDEXED,
      record_id UNINDEXED,
      kind UNINDEXED,
      tokens_text,
      tokenize='unicode61'
    );

    CREATE TABLE IF NOT EXISTS ref_holds (
      hold_id TEXT PRIMARY KEY,
      holder_kind TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(holder_kind, holder_id, target_kind, target_key)
    );
    CREATE INDEX IF NOT EXISTS idx_ref_holds_target ON ref_holds(target_kind, target_key);
    CREATE INDEX IF NOT EXISTS idx_ref_holds_holder ON ref_holds(holder_kind, holder_id);

    CREATE TABLE IF NOT EXISTS parse_jobs (
      job_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      canvas_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      parse_generation INTEGER NOT NULL,
      source_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      images_only INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      idempotency_key TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_parse_jobs_status ON parse_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_parse_jobs_idem ON parse_jobs(idempotency_key);

    CREATE TABLE IF NOT EXISTS upload_intents (
      intent_id TEXT PRIMARY KEY,
      temp_path TEXT NOT NULL,
      source_hash TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS upload_idempotency (
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      source_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(session_id, idempotency_key)
    );

    CREATE TABLE IF NOT EXISTS object_gc_marks (
      source_hash TEXT PRIMARY KEY,
      marked_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS visual_assets (
      asset_id TEXT PRIMARY KEY,
      source_hash TEXT NOT NULL,
      version_key TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_visual_assets_hash ON visual_assets(source_hash);

    INSERT OR IGNORE INTO upload_idempotency(session_id, idempotency_key, source_hash, source_id, created_at)
      SELECT session_id, idempotency_key, source_hash, source_id, created_at
      FROM parse_jobs
      WHERE idempotency_key IS NOT NULL AND idempotency_key != '';
  `);
  // Idempotent column upgrade for existing v4 DBs: ensure monotonic `max_parse_generation` column exists.
  const csCols = db.prepare('PRAGMA table_info(canvas_sources)').all() as Array<{ name: string }>;
  if (!csCols.some(c => c.name === 'max_parse_generation')) {
    db.exec('ALTER TABLE canvas_sources ADD COLUMN max_parse_generation INTEGER NOT NULL DEFAULT 0;');
  }
  db.exec(`
    UPDATE canvas_sources
    SET max_parse_generation = MAX(
      max_parse_generation,
      current_parse_generation,
      COALESCE((SELECT MAX(parse_generation) FROM source_versions sv WHERE sv.source_id = canvas_sources.id AND sv.version = canvas_sources.current_version), 0),
      COALESCE((SELECT MAX(parse_generation) FROM parse_jobs pj WHERE pj.source_id = canvas_sources.id AND pj.version = canvas_sources.current_version), 0)
    );
  `);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/** Single-writer cold SQLite store; all write calls MUST run inside main-thread DB transactions. */
export class ColdSourceStore {
  constructor(private readonly db: DatabaseSync) {}

  upsertCanvasSource(source: {
    id: string; canvasId: string; folderPath?: string; name: string;
    currentVersion: number; currentParseGeneration: number; maxParseGeneration?: number; currentVersionKey: string;
    lifecycle?: 'active' | 'deleted'; temporary?: boolean; workspaceId?: string;
    createdAt: string; updatedAt: string;
  }): void {
    const maxGen = Math.max(source.currentParseGeneration, source.maxParseGeneration ?? 0);
    this.db.prepare(`
      INSERT INTO canvas_sources(id, canvas_id, folder_path, name, current_version, current_parse_generation,
        max_parse_generation, current_version_key, lifecycle, temporary, workspace_id, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        folder_path=excluded.folder_path,
        name=excluded.name,
        current_version=excluded.current_version,
        current_parse_generation=excluded.current_parse_generation,
        max_parse_generation=CASE
          WHEN excluded.current_version > canvas_sources.current_version THEN excluded.max_parse_generation
          ELSE MAX(canvas_sources.max_parse_generation, excluded.max_parse_generation, excluded.current_parse_generation)
        END,
        current_version_key=excluded.current_version_key,
        lifecycle=excluded.lifecycle,
        temporary=excluded.temporary,
        workspace_id=excluded.workspace_id,
        updated_at=excluded.updated_at
    `).run(
      source.id, source.canvasId, source.folderPath ?? '/', source.name,
      source.currentVersion, source.currentParseGeneration, maxGen, source.currentVersionKey,
      source.lifecycle ?? 'active', source.temporary ? 1 : 0, source.workspaceId ?? null,
      source.createdAt, source.updatedAt,
    );
  }

  /** Monotonically allocate the next unused parse generation for `(sourceId, version)` so rewinding
   *  display pointers (e.g. after closeTemporary) can NEVER overwrite a still-held versionKey. */
  nextParseGeneration(sourceId: string, version: number): number {
    const cs = this.db.prepare('SELECT current_version, current_parse_generation, max_parse_generation FROM canvas_sources WHERE id=?').get(sourceId);
    const sv = this.db.prepare('SELECT MAX(parse_generation) AS m FROM source_versions WHERE source_id=? AND version=?').get(sourceId, version);
    const pj = this.db.prepare('SELECT MAX(parse_generation) AS m FROM parse_jobs WHERE source_id=? AND version=?').get(sourceId, version);
    const highest = Math.max(
      cs && Number(cs.current_version) === version ? Math.max(Number(cs.current_parse_generation ?? 0), Number(cs.max_parse_generation ?? 0)) : 0,
      Number(sv?.m ?? 0),
      Number(pj?.m ?? 0),
    );
    return highest + 1;
  }

  upsertSourceVersion(record: SourceVersionRecord): void {
    this.db.prepare(`
      INSERT INTO source_versions(version_key, source_id, canvas_id, version, parse_generation, source_hash,
        name, mime_type, format, size, ingest_phase, status, capabilities_json, metrics_json, brief,
        visual_state, width, height, first_frame_only, pages, ocr_pages_json, failed_pages_json,
        error, encoding, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(version_key) DO UPDATE SET
        ingest_phase=excluded.ingest_phase,
        status=excluded.status,
        capabilities_json=excluded.capabilities_json,
        metrics_json=excluded.metrics_json,
        brief=excluded.brief,
        visual_state=excluded.visual_state,
        width=excluded.width,
        height=excluded.height,
        first_frame_only=excluded.first_frame_only,
        pages=excluded.pages,
        ocr_pages_json=excluded.ocr_pages_json,
        failed_pages_json=excluded.failed_pages_json,
        error=excluded.error,
        encoding=excluded.encoding
    `).run(
      record.versionKey, record.sourceId, record.canvasId, record.version, record.parseGeneration,
      record.sourceHash, record.name, record.mimeType, record.format, record.size,
      record.ingestPhase, record.status, JSON.stringify(record.capabilities), JSON.stringify(record.metrics),
      record.brief ?? null, record.visualState ?? null, record.width ?? null, record.height ?? null,
      record.firstFrameOnly ? 1 : 0, record.pages ?? null,
      record.ocrPages ? JSON.stringify(record.ocrPages) : null,
      record.failedPages ? JSON.stringify(record.failedPages) : null,
      record.error ?? null, record.encoding ?? null, record.createdAt,
    );
  }

  saveOutline(versionKey: string, outline: SourceOutline): void {
    this.db.prepare(`
      INSERT INTO source_outlines(version_key, outline_json) VALUES(?,?)
      ON CONFLICT(version_key) DO UPDATE SET outline_json=excluded.outline_json
    `).run(versionKey, JSON.stringify(outline));
  }

  getOutline(versionKey: string): SourceOutline | undefined {
    const row = this.db.prepare('SELECT outline_json FROM source_outlines WHERE version_key=?').get(versionKey);
    const outline = row ? parseJson<SourceOutline | undefined>(row.outline_json, undefined) : undefined;
    if (outline?.tables?.length) {
      return {
        ...outline,
        tables: outline.tables.map(t => ({ ...t, columns: normalizeTableColumnNames(t.columns) })),
      };
    }
    return outline;
  }

  saveChunks(versionKey: string, sourceId: string, canvasId: string, chunks: ArtifactChunk[]): void {
    this.db.prepare('DELETE FROM source_chunks WHERE version_key=?').run(versionKey);
    this.db.prepare('DELETE FROM source_chunks_fts WHERE version_key=?').run(versionKey);
    const putChunk = this.db.prepare(`
      INSERT INTO source_chunks(version_key, chunk_id, ordinal, section_id, section_path_json, page,
        start_off, end_off, extraction, text, hash)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `);
    const putFts = this.db.prepare(`
      INSERT INTO source_chunks_fts(version_key, source_id, canvas_id, chunk_id, section_path, tokens_text)
      VALUES(?,?,?,?,?,?)
    `);
    for (const chunk of chunks) {
      const extraction: 'native' | 'ocr' = chunk.extraction ?? (chunk.searchOnly ? 'ocr' : 'native');
      const sectionPath = chunk.sectionPath ?? [];
      putChunk.run(
        versionKey, chunk.id, chunk.ordinal, chunk.sectionId ?? null,
        sectionPath.length ? JSON.stringify(sectionPath) : null,
        chunk.page ?? null, chunk.start, chunk.end, extraction, chunk.text, chunk.hash,
      );
      putFts.run(
        versionKey, sourceId, canvasId, chunk.id,
        tokenizeForFts(sectionPath.join(' ')),
        tokenizeForFts(chunk.text),
      );
    }
  }

  getChunks(versionKey: string): ArtifactChunk[] {
    const rows = this.db.prepare(`
      SELECT chunk_id, ordinal, section_id, section_path_json, page, start_off, end_off, extraction, text, hash
      FROM source_chunks WHERE version_key=? ORDER BY ordinal ASC
    `).all(versionKey);
    return rows.map(row => ({
      id: String(row.chunk_id),
      ordinal: Number(row.ordinal),
      ...(row.section_id ? { sectionId: String(row.section_id) } : {}),
      ...(row.section_path_json ? { sectionPath: parseJson<string[]>(row.section_path_json, []) } : {}),
      ...(row.page !== null && row.page !== undefined ? { page: Number(row.page) } : {}),
      start: Number(row.start_off),
      end: Number(row.end_off),
      extraction: (row.extraction === 'ocr' ? 'ocr' : 'native') as 'native' | 'ocr',
      text: String(row.text),
      hash: String(row.hash),
    }));
  }

  getChunksByArtifact(artifact: Pick<Artifact, 'id' | 'version' | 'parseGeneration' | 'versionKey' | 'chunks'>): ArtifactChunk[] {
    if (artifact.chunks?.length) return artifact.chunks;
    if (artifact.versionKey) {
      // Explicit versionKey must resolve strictly to that exact parse generation (never silently fall back to latest!).
      return this.getChunks(artifact.versionKey);
    }
    if (artifact.parseGeneration !== undefined) {
      return this.getChunks(makeVersionKey(artifact.id, artifact.version, artifact.parseGeneration));
    }
    // Legacy compatibility only when neither versionKey nor parseGeneration was ever stamped;
    // restrict to original v3 generation (`<= 1`) so missing g1 NEVER silently reads g2+!
    const row = this.db.prepare(`
      SELECT version_key FROM source_versions
      WHERE source_id=? AND version=? AND parse_generation <= 1 ORDER BY parse_generation DESC LIMIT 1
    `).get(artifact.id, artifact.version);
    return row ? this.getChunks(String(row.version_key)) : [];
  }

  getChunkIdsByArtifact(artifact: Pick<Artifact, 'id' | 'version' | 'parseGeneration' | 'versionKey' | 'chunks'>): string[] {
    if (artifact.chunks?.length) return artifact.chunks.map(c => c.id);
    if (artifact.versionKey) {
      const rows = this.db.prepare('SELECT chunk_id FROM source_chunks WHERE version_key=? ORDER BY ordinal ASC').all(artifact.versionKey);
      return rows.map(r => String(r.chunk_id));
    }
    if (artifact.parseGeneration !== undefined) {
      const key = makeVersionKey(artifact.id, artifact.version, artifact.parseGeneration);
      return this.db.prepare('SELECT chunk_id FROM source_chunks WHERE version_key=? ORDER BY ordinal ASC').all(key)
        .map(r => String(r.chunk_id));
    }
    const row = this.db.prepare(`
      SELECT version_key FROM source_versions
      WHERE source_id=? AND version=? AND parse_generation <= 1 ORDER BY parse_generation DESC LIMIT 1
    `).get(artifact.id, artifact.version);
    if (!row) return [];
    return this.db.prepare('SELECT chunk_id FROM source_chunks WHERE version_key=? ORDER BY ordinal ASC')
      .all(String(row.version_key)).map(r => String(r.chunk_id));
  }

  saveTables(versionKey: string, tables: StoredTableData[]): void {
    this.db.prepare('DELETE FROM source_tables WHERE version_key=?').run(versionKey);
    const put = this.db.prepare('INSERT INTO source_tables(version_key, sheet_name, schema_json, rows_json) VALUES(?,?,?,?)');
    for (const table of tables) {
      put.run(versionKey, table.schema.sheet, JSON.stringify(table.schema), JSON.stringify(table.rows));
    }
  }

  getTable(versionKey: string, sheet?: string): StoredTableData | undefined {
    const row = sheet
      ? this.db.prepare('SELECT schema_json, rows_json FROM source_tables WHERE version_key=? AND sheet_name=?').get(versionKey, sheet)
      : this.db.prepare('SELECT schema_json, rows_json FROM source_tables WHERE version_key=? ORDER BY rowid ASC LIMIT 1').get(versionKey);
    if (!row) return undefined;
    const schema = parseJson<SourceTableSchema | undefined>(row.schema_json, undefined);
    const rows = parseJson<Array<Array<string | number | boolean | null>>>(row.rows_json, []);
    return schema ? { schema: { ...schema, columns: normalizeTableColumnNames(schema.columns) }, rows } : undefined;
  }

  listTableSchemas(versionKey: string): SourceTableSchema[] {
    return this.db.prepare('SELECT schema_json FROM source_tables WHERE version_key=? ORDER BY rowid ASC').all(versionKey)
      .map(row => parseJson<SourceTableSchema | undefined>(row.schema_json, undefined))
      .filter((s): s is SourceTableSchema => Boolean(s))
      .map(s => ({ ...s, columns: normalizeTableColumnNames(s.columns) }));
  }

  searchChunksFts(options: {
    canvasId?: string; versionKeys: string[]; query: string; limit?: number;
    sectionIds?: string[]; startPage?: number; endPage?: number;
  }): FtsChunkHit[] {
    if (!options.versionKeys.length) return [];
    const match = buildFtsMatchQuery(options.query);
    if (!match) return [];
    const limit = Math.max(1, Math.min(200, options.limit ?? 32));
    const placeholders = options.versionKeys.map(() => '?').join(',');
    const params: unknown[] = [match, ...options.versionKeys];
    let filterSql = `f.version_key IN (${placeholders})`;
    if (options.canvasId) { filterSql += ' AND f.canvas_id = ?'; params.push(options.canvasId); }
    if (options.sectionIds?.length) {
      filterSql += ` AND c.section_id IN (${options.sectionIds.map(() => '?').join(',')})`;
      params.push(...options.sectionIds);
    }
    if (options.startPage !== undefined) { filterSql += ' AND c.page >= ?'; params.push(options.startPage); }
    if (options.endPage !== undefined) { filterSql += ' AND c.page <= ?'; params.push(options.endPage); }
    params.push(limit);
    const rows = this.db.prepare(`
      SELECT f.version_key, f.source_id, f.canvas_id, f.chunk_id,
             c.ordinal, c.section_id, c.section_path_json, c.page, c.start_off, c.end_off, c.extraction, c.text, c.hash,
             bm25(source_chunks_fts, 2.0, 1.0) AS rank_score
      FROM source_chunks_fts f
      JOIN source_chunks c ON c.version_key = f.version_key AND c.chunk_id = f.chunk_id
      WHERE source_chunks_fts MATCH ? AND ${filterSql}
      ORDER BY rank_score ASC, c.ordinal ASC
      LIMIT ?
    `).all(...params);
    return rows.map(row => ({
      versionKey: String(row.version_key),
      sourceId: String(row.source_id),
      canvasId: String(row.canvas_id),
      chunkId: String(row.chunk_id),
      ordinal: Number(row.ordinal),
      ...(row.section_id ? { sectionId: String(row.section_id) } : {}),
      ...(row.section_path_json ? { sectionPath: parseJson<string[]>(row.section_path_json, []) } : {}),
      ...(row.page !== null && row.page !== undefined ? { page: Number(row.page) } : {}),
      start: Number(row.start_off),
      end: Number(row.end_off),
      extraction: (row.extraction === 'ocr' ? 'ocr' : 'native') as 'native' | 'ocr',
      text: String(row.text),
      hash: String(row.hash),
      score: Math.max(0.01, 1 / (1 + Math.abs(Number(row.rank_score) || 0))),
    }));
  }

  upsertHistoryFts(record: {
    canvasId: string; sessionId: string; taskId: string; recordId: string;
    kind: 'message' | 'progress' | 'tool_call' | 'archived_note'; text: string;
  }): void {
    this.db.prepare('DELETE FROM history_records_fts WHERE session_id=? AND kind=? AND record_id=?')
      .run(record.sessionId, record.kind, record.recordId);
    const tokens = tokenizeForFts(record.text, 40_000);
    if (!tokens) return;
    this.db.prepare(`
      INSERT INTO history_records_fts(canvas_id, session_id, task_id, record_id, kind, tokens_text)
      VALUES(?,?,?,?,?,?)
    `).run(record.canvasId, record.sessionId, record.taskId, record.recordId, record.kind, tokens);
  }

  deleteHistoryFtsRecord(sessionId: string, kind: 'message' | 'progress' | 'tool_call' | 'archived_note', recordId: string): void {
    this.db.prepare('DELETE FROM history_records_fts WHERE session_id=? AND kind=? AND record_id=?')
      .run(sessionId, kind, recordId);
  }

  deleteHistoryFtsBySession(sessionId: string): void {
    this.db.prepare('DELETE FROM history_records_fts WHERE session_id=?').run(sessionId);
  }

  searchHistoryFts(options: {
    canvasId: string; sessionIds?: string[]; taskIds?: string[];
    kinds?: Array<'message' | 'progress' | 'tool_call' | 'archived_note'>;
    archivedNoteSessionId?: string;
    query: string; limit?: number;
  }): HistoryFtsHit[] {
    const match = buildFtsMatchQuery(options.query);
    if (!match) return [];
    const params: unknown[] = [match, options.canvasId];
    let where = 'canvas_id = ?';
    if (options.sessionIds?.length) {
      where += ` AND session_id IN (${options.sessionIds.map(() => '?').join(',')})`;
      params.push(...options.sessionIds);
    }
    if (options.taskIds?.length) {
      where += ` AND task_id IN (${options.taskIds.map(() => '?').join(',')})`;
      params.push(...options.taskIds);
    }
    if (options.kinds?.length) {
      where += ` AND kind IN (${options.kinds.map(() => '?').join(',')})`;
      params.push(...options.kinds);
    }
    if (options.archivedNoteSessionId !== undefined) {
      where += " AND (kind != 'archived_note' OR session_id = ?)";
      params.push(options.archivedNoteSessionId);
    }
    params.push(Math.max(1, Math.min(200, options.limit ?? 30)));
    const rows = this.db.prepare(`
      SELECT canvas_id, session_id, task_id, record_id, kind, bm25(history_records_fts) AS rank_score
      FROM history_records_fts
      WHERE history_records_fts MATCH ? AND ${where}
      ORDER BY rank_score ASC
      LIMIT ?
    `).all(...params);
    return rows.map(row => ({
      canvasId: String(row.canvas_id),
      sessionId: String(row.session_id),
      taskId: String(row.task_id),
      recordId: String(row.record_id),
      kind: String(row.kind) as HistoryFtsHit['kind'],
      snippet: '',
      score: Math.max(0.01, 1 / (1 + Math.abs(Number(row.rank_score) || 0))),
    }));
  }

  listCanvasSources(canvasId?: string, includeDeleted = false): CanvasSource[] {
    const sql = `
      SELECT s.id, s.canvas_id, s.folder_path, s.name, s.current_version, s.current_parse_generation,
             s.current_version_key, s.lifecycle, s.temporary, s.workspace_id, s.created_at, s.updated_at,
             v.source_hash, v.mime_type, v.format, v.size, v.ingest_phase, v.status,
             v.capabilities_json, v.metrics_json, v.brief, v.visual_state, v.width, v.height,
             v.first_frame_only, v.pages, v.ocr_pages_json, v.failed_pages_json, v.error, v.encoding
      FROM canvas_sources s
      LEFT JOIN source_versions v ON v.version_key = s.current_version_key
      WHERE 1=1 ${canvasId ? 'AND s.canvas_id = ?' : ''} ${includeDeleted ? '' : "AND s.lifecycle != 'deleted'"}
      ORDER BY s.updated_at DESC, s.id ASC
    `;
    const rows = canvasId ? this.db.prepare(sql).all(canvasId) : this.db.prepare(sql).all();
    return rows.map(row => ({
      id: String(row.id),
      canvasId: String(row.canvas_id),
      folderPath: String(row.folder_path ?? '/'),
      name: String(row.name),
      currentVersion: Number(row.current_version),
      currentParseGeneration: Number(row.current_parse_generation ?? 0),
      currentVersionKey: String(row.current_version_key),
      lifecycle: (row.lifecycle === 'deleted' ? 'deleted' : 'active') as 'active' | 'deleted',
      ...(Number(row.temporary) ? { temporary: true } : {}),
      ...(row.workspace_id ? { workspaceId: String(row.workspace_id) } : {}),
      mimeType: String(row.mime_type ?? 'application/octet-stream'),
      format: String(row.format ?? 'text') as SourceFormat,
      size: Number(row.size ?? 0),
      sourceHash: String(row.source_hash ?? ''),
      ingestPhase: String(row.ingest_phase ?? 'ready') as IngestPhase,
      status: String(row.status ?? 'ready') as CanvasSource['status'],
      capabilities: parseJson<SourceCapability[]>(row.capabilities_json, ['text']),
      metrics: parseJson<SourceMetrics>(row.metrics_json, {}),
      ...(row.brief ? { brief: String(row.brief) } : {}),
      ...(row.visual_state ? { visualState: String(row.visual_state) as 'available' | 'unavailable' } : {}),
      ...(row.width !== null && row.width !== undefined ? { width: Number(row.width) } : {}),
      ...(row.height !== null && row.height !== undefined ? { height: Number(row.height) } : {}),
      ...(Number(row.first_frame_only) ? { firstFrameOnly: true } : {}),
      ...(row.pages !== null && row.pages !== undefined ? { pages: Number(row.pages) } : {}),
      ...(row.ocr_pages_json ? { ocrPages: parseJson<number[]>(row.ocr_pages_json, []) } : {}),
      ...(row.failed_pages_json ? { failedPages: parseJson<number[]>(row.failed_pages_json, []) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      ...(row.encoding ? { encoding: String(row.encoding) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  getSourceVersion(versionKey: string): SourceVersionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM source_versions WHERE version_key=?').get(versionKey);
    if (!row) return undefined;
    return this.mapVersionRow(row);
  }

  getLatestVersion(sourceId: string, version?: number): SourceVersionRecord | undefined {
    const row = version !== undefined
      ? this.db.prepare('SELECT * FROM source_versions WHERE source_id=? AND version=? ORDER BY parse_generation DESC LIMIT 1').get(sourceId, version)
      : this.db.prepare('SELECT * FROM source_versions WHERE source_id=? ORDER BY version DESC, parse_generation DESC LIMIT 1').get(sourceId);
    return row ? this.mapVersionRow(row) : undefined;
  }

  private mapVersionRow(row: Record<string, unknown>): SourceVersionRecord {
    return {
      versionKey: String(row.version_key),
      sourceId: String(row.source_id),
      canvasId: String(row.canvas_id),
      version: Number(row.version),
      parseGeneration: Number(row.parse_generation ?? 0),
      sourceHash: String(row.source_hash),
      name: String(row.name),
      mimeType: String(row.mime_type),
      format: String(row.format) as SourceFormat,
      size: Number(row.size),
      ingestPhase: String(row.ingest_phase) as IngestPhase,
      status: String(row.status) as SourceVersionRecord['status'],
      capabilities: parseJson<SourceCapability[]>(row.capabilities_json, ['text']),
      metrics: parseJson<SourceMetrics>(row.metrics_json, {}),
      ...(row.brief ? { brief: String(row.brief) } : {}),
      ...(row.visual_state ? { visualState: String(row.visual_state) as 'available' | 'unavailable' } : {}),
      ...(row.width !== null && row.width !== undefined ? { width: Number(row.width) } : {}),
      ...(row.height !== null && row.height !== undefined ? { height: Number(row.height) } : {}),
      ...(Number(row.first_frame_only) ? { firstFrameOnly: true } : {}),
      ...(row.pages !== null && row.pages !== undefined ? { pages: Number(row.pages) } : {}),
      ...(row.ocr_pages_json ? { ocrPages: parseJson<number[]>(row.ocr_pages_json, []) } : {}),
      ...(row.failed_pages_json ? { failedPages: parseJson<number[]>(row.failed_pages_json, []) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      ...(row.encoding ? { encoding: String(row.encoding) } : {}),
      createdAt: String(row.created_at),
    };
  }

  /** Record a derived visual asset so GC cleans visual/*.png alongside its parent object. */
  recordVisualAsset(assetId: string, sourceHash: string, versionKey?: string): void {
    this.db.prepare(`
      INSERT INTO visual_assets(asset_id, source_hash, version_key, created_at)
      VALUES(?,?,?,?) ON CONFLICT(asset_id) DO NOTHING
    `).run(assetId, sourceHash, versionKey ?? null, new Date().toISOString());
  }

  visualAssetsForHash(sourceHash: string): string[] {
    return this.db.prepare('SELECT asset_id FROM visual_assets WHERE source_hash=?').all(sourceHash)
      .map(row => String(row.asset_id));
  }

  deleteVisualAssetRecords(sourceHash: string): void {
    this.db.prepare('DELETE FROM visual_assets WHERE source_hash=?').run(sourceHash);
  }

  /** Unified transactional hold edge. Fails if target object is marked for GC deletion. */
  addHold(holderKind: string, holderId: string, targetKind: 'version' | 'object' | 'session', targetKey: string): void {
    if (targetKind === 'object') {
      const marked = this.db.prepare('SELECT 1 FROM object_gc_marks WHERE source_hash=?').get(targetKey);
      if (marked) throw new Error('目标原件正在回收，无法建立新持有');
    }
    this.db.prepare(`
      INSERT INTO ref_holds(hold_id, holder_kind, holder_id, target_kind, target_key, created_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(holder_kind, holder_id, target_kind, target_key) DO NOTHING
    `).run(`hold:${randomUUID()}`, holderKind, holderId, targetKind, targetKey, new Date().toISOString());
  }

  removeHolds(holderKind: string, holderId: string): void {
    this.db.prepare('DELETE FROM ref_holds WHERE holder_kind=? AND holder_id=?').run(holderKind, holderId);
  }

  removeHold(holderKind: string, holderId: string, targetKind: 'version' | 'object' | 'session', targetKey: string): void {
    this.db.prepare('DELETE FROM ref_holds WHERE holder_kind=? AND holder_id=? AND target_kind=? AND target_key=?')
      .run(holderKind, holderId, targetKind, targetKey);
  }

  hasAnyHold(targetKind: 'version' | 'object' | 'session', targetKey: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM ref_holds WHERE target_kind=? AND target_key=? LIMIT 1').get(targetKind, targetKey));
  }

  /** Lists all `(targetKind, targetKey)` pairs held by a specific holder before releasing its holds. */
  listHeldTargets(holderKind: string, holderId: string): Array<{ targetKind: 'version' | 'object' | 'session'; targetKey: string }> {
    return this.db.prepare('SELECT target_kind, target_key FROM ref_holds WHERE holder_kind=? AND holder_id=?')
      .all(holderKind, holderId)
      .map(row => ({
        targetKind: String(row.target_kind) as 'version' | 'object' | 'session',
        targetKey: String(row.target_key),
      }));
  }

  /** Returns true iff `workspaceId` still holds any `workspace -> version` hold whose version uses `sourceHash`. */
  hasWorkspaceVersionHoldForObject(workspaceId: string, sourceHash: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1
      FROM ref_holds h
      JOIN source_versions sv ON sv.version_key = h.target_key
      WHERE h.holder_kind = 'workspace'
        AND h.holder_id = ?
        AND h.target_kind = 'version'
        AND sv.source_hash = ?
      LIMIT 1
    `).get(workspaceId, sourceHash));
  }

  hasOnlyUploadIntentHold(sourceHash: string): boolean {
    const rows = this.db.prepare("SELECT holder_kind FROM ref_holds WHERE target_kind='object' AND target_key=?").all(sourceHash);
    return rows.length > 0 && rows.every(r => String(r.holder_kind) === 'upload_intent');
  }

  hasAuthorizedVersionHold(
    versionKey: string,
    allowedTaskIds: Iterable<string>,
    allowedWorkspaceIds: Iterable<string>,
    allowedSnapshotIds?: Iterable<string>,
  ): boolean {
    const rows = this.db.prepare("SELECT holder_kind, holder_id FROM ref_holds WHERE target_kind='version' AND target_key=?").all(versionKey);
    if (!rows.length) return false;
    const tasks = new Set(allowedTaskIds);
    const workspaces = new Set(allowedWorkspaceIds);
    const snapshots = allowedSnapshotIds ? new Set(allowedSnapshotIds) : undefined;
    return rows.some(row => {
      const kind = String(row.holder_kind);
      const hid = String(row.holder_id);
      if (kind === 'task_binding') return tasks.has(hid);
      if (kind === 'note_delivery' || kind === 'workspace') return workspaces.has(hid);
      if (kind === 'snapshot' && snapshots) return snapshots.has(hid);
      return false;
    });
  }

  migrateParseJobWorkspace(sourceId: string, workspaceId: string): void {
    this.db.prepare("UPDATE parse_jobs SET workspace_id=?, updated_at=? WHERE source_id=? AND status IN ('queued','running')")
      .run(workspaceId, new Date().toISOString(), sourceId);
  }

  findNoteDeliveryHolder(versionKey: string): string | undefined {
    const row = this.db.prepare(
      "SELECT holder_id FROM ref_holds WHERE holder_kind='note_delivery' AND target_kind='version' AND target_key=? LIMIT 1",
    ).get(versionKey);
    return row ? String(row.holder_id) : undefined;
  }

  listSourceVersionKeysForSource(sourceId: string): string[] {
    return this.db.prepare('SELECT version_key FROM source_versions WHERE source_id=?').all(sourceId)
      .map(row => String(row.version_key));
  }

  deleteSourceVersionData(versionKey: string): boolean {
    if (this.hasAnyHold('version', versionKey)) return false;
    this.db.prepare('DELETE FROM source_chunks_fts WHERE version_key=?').run(versionKey);
    this.db.prepare('DELETE FROM source_chunks WHERE version_key=?').run(versionKey);
    this.db.prepare('DELETE FROM source_outlines WHERE version_key=?').run(versionKey);
    this.db.prepare('DELETE FROM source_tables WHERE version_key=?').run(versionKey);
    this.db.prepare('DELETE FROM source_versions WHERE version_key=?').run(versionKey);
    return true;
  }

  getUploadIdempotency(sessionId: string, idempotencyKey: string): { sourceHash: string; sourceId: string } | undefined {
    const row = this.db.prepare(
      'SELECT source_hash, source_id FROM upload_idempotency WHERE session_id=? AND idempotency_key=?',
    ).get(sessionId, idempotencyKey);
    return row ? { sourceHash: String(row.source_hash), sourceId: String(row.source_id) } : undefined;
  }

  recordUploadIdempotency(sessionId: string, idempotencyKey: string, sourceHash: string, sourceId: string): void {
    this.db.prepare(`
      INSERT INTO upload_idempotency(session_id, idempotency_key, source_hash, source_id, created_at)
      VALUES(?,?,?,?,?)
    `).run(sessionId, idempotencyKey, sourceHash, sourceId, new Date().toISOString());
  }

  isObjectMarkedForGc(sourceHash: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM object_gc_marks WHERE source_hash=?').get(sourceHash));
  }

  markObjectForGc(sourceHash: string): boolean {
    if (this.hasAnyHold('object', sourceHash)) return false;
    this.db.prepare('INSERT INTO object_gc_marks(source_hash, marked_at) VALUES(?,?) ON CONFLICT(source_hash) DO NOTHING')
      .run(sourceHash, new Date().toISOString());
    return true;
  }

  releaseObjectGcMark(sourceHash: string): void {
    this.db.prepare('DELETE FROM object_gc_marks WHERE source_hash=?').run(sourceHash);
  }

  /** Durable parse job queue helpers for two-phase ingest & crash recovery. */
  createParseJob(job: ParseJobRecord): void {
    this.db.prepare(`
      INSERT INTO parse_jobs(job_id, source_id, canvas_id, workspace_id, session_id, version, parse_generation,
        source_hash, name, mime_type, images_only, status, idempotency_key, error, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      job.jobId, job.sourceId, job.canvasId, job.workspaceId, job.sessionId, job.version, job.parseGeneration,
      job.sourceHash, job.name, job.mimeType, job.imagesOnly ? 1 : 0, job.status,
      job.idempotencyKey ?? null, job.error ?? null, job.createdAt, job.updatedAt,
    );
  }

  updateParseJobStatus(jobId: string, status: ParseJobRecord['status'], error?: string): void {
    this.db.prepare('UPDATE parse_jobs SET status=?, error=?, updated_at=? WHERE job_id=?')
      .run(status, error ?? null, new Date().toISOString(), jobId);
  }

  findParseJobByIdempotencyKey(key: string): ParseJobRecord | undefined {
    const row = this.db.prepare('SELECT * FROM parse_jobs WHERE idempotency_key=? ORDER BY created_at DESC LIMIT 1').get(key);
    return row ? this.mapParseJob(row) : undefined;
  }

  listPendingParseJobs(): ParseJobRecord[] {
    return this.db.prepare("SELECT * FROM parse_jobs WHERE status IN ('queued','running') ORDER BY created_at ASC").all()
      .map(row => this.mapParseJob(row));
  }

  private mapParseJob(row: Record<string, unknown>): ParseJobRecord {
    return {
      jobId: String(row.job_id),
      sourceId: String(row.source_id),
      canvasId: String(row.canvas_id),
      workspaceId: String(row.workspace_id),
      sessionId: String(row.session_id),
      version: Number(row.version),
      parseGeneration: Number(row.parse_generation),
      sourceHash: String(row.source_hash),
      name: String(row.name),
      mimeType: String(row.mime_type),
      imagesOnly: Boolean(Number(row.images_only)),
      status: String(row.status) as ParseJobRecord['status'],
      ...(row.idempotency_key ? { idempotencyKey: String(row.idempotency_key) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  recordUploadIntent(intentId: string, tempPath: string, sourceHash?: string): void {
    this.db.prepare(`
      INSERT INTO upload_intents(intent_id, temp_path, source_hash, status, created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(intent_id) DO UPDATE SET source_hash=excluded.source_hash, status=excluded.status
    `).run(intentId, tempPath, sourceHash ?? null, 'pending', new Date().toISOString());
  }

  clearUploadIntent(intentId: string): void {
    this.db.prepare('DELETE FROM upload_intents WHERE intent_id=?').run(intentId);
  }

  listUploadIntents(): Array<{ intentId: string; tempPath: string; sourceHash?: string }> {
    return this.db.prepare('SELECT intent_id, temp_path, source_hash FROM upload_intents').all().map(row => ({
      intentId: String(row.intent_id),
      tempPath: String(row.temp_path),
      ...(row.source_hash ? { sourceHash: String(row.source_hash) } : {}),
    }));
  }

  /** Helper to compute a concise extraction kind summary for SourceMetrics / brief. */
  static inferFormatFromMime(mimeType: string, name: string): SourceFormat {
    const ext = name.toLowerCase().slice(name.lastIndexOf('.'));
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType === 'application/pdf' || ext === '.pdf') return 'pdf';
    if (ext === '.docx' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    if (ext === '.xlsx' || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
    if (ext === '.pptx' || mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
    if (ext === '.epub' || mimeType === 'application/epub+zip') return 'epub';
    if (mimeType === 'text/csv' || mimeType === 'application/csv' || ext === '.csv') return 'csv';
    if (mimeType === 'application/json' || mimeType === 'text/json' || ext === '.json') return 'json';
    if (mimeType === 'text/markdown' || mimeType === 'text/x-markdown' || ext === '.md' || ext === '.markdown') return 'markdown';
    if (mimeType === 'text/html' || ext === '.html' || ext === '.htm') return 'html';
    if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.sql', '.sh', '.ps1', '.yaml', '.yml', '.toml', '.xml', '.css', '.scss', '.vue', '.svelte'].includes(ext)) return 'code';
    return 'text';
  }

  static capabilitiesForFormat(format: SourceFormat, visualState?: 'available' | 'unavailable'): SourceCapability[] {
    if (format === 'image') return ['vision'];
    if (format === 'pdf') return visualState === 'unavailable' ? ['outline', 'text'] : ['outline', 'text', 'vision'];
    if (format === 'csv' || format === 'xlsx') return ['outline', 'text', 'table_query'];
    if (format === 'json') return ['outline', 'text', 'table_query'];
    if (format === 'pptx') return ['outline', 'text'];
    return ['outline', 'text'];
  }

  static buildBrief(artifact: Pick<Artifact, 'mimeType' | 'name' | 'pages' | 'ocrPages' | 'width' | 'height' | 'chunks'>, format: SourceFormat, extraction?: ExtractionKind): string {
    if (format === 'image' && artifact.width && artifact.height) return `图片 ${artifact.width}×${artifact.height}`;
    if (format === 'pdf') {
      const parts = [artifact.pages ? `${artifact.pages}页 PDF` : 'PDF'];
      if (artifact.ocrPages?.length) parts.push(`含 ${artifact.ocrPages.length} 页 OCR`);
      if (extraction === 'failed') parts.push('含未解析页');
      return parts.join(' · ');
    }
    const first = artifact.chunks?.[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 80);
    return first ? first : `${format.toUpperCase()} 资料`;
  }
}
