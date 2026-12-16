import { recordCanvasChanges } from './canvasFreshness';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SOUND_SETTINGS } from '@/shared/soundSettings';
import { DEFAULT_PERSONALIZATION, normalizePersonalizationSettings } from '@/shared/canvasBackgrounds';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppSnapshot, ContextManifest, WorkspaceEvent } from '../domain';
import { DEFAULT_PROVIDER } from '../domain';
import { DEFAULT_CONTEXT_PRESET } from '../contextCapacity';
import { capturePresentation } from './presentationLog';
import { runDefaultSchemaMigrations } from './migrationRunner';
import { CURRENT_SCHEMA_VERSION } from './storageMigrations';
import { ColdSourceStore } from './coldStore';
import type { CanvasSource } from '../sources';
import { DEFAULT_WEB_BASE_URL, usableCredential, webCapabilityAvailable, webConnectionHasCredential } from '../webAccess';
import {
  activeRepositoryTransactions, collections, liveRepositoryStates, metadata, presentationCollections, RepositoryRows, RepositoryTransaction, restoreObject,
  type Collection, type Metadata,
} from './repositoryTransaction';

export type { RepositoryTransaction } from './repositoryTransaction';
export { transactionFor } from './repositoryTransaction';
const metadataBody = (state: AppSnapshot, key: Metadata) => JSON.stringify(state[key] ?? (key === 'soundSettings' ? DEFAULT_SOUND_SETTINGS : null));

function synchronous<T>(value: T): T {
  if (value && (typeof value === 'object' || typeof value === 'function') && typeof (value as unknown as PromiseLike<unknown>).then === 'function') {
    throw new Error('Repository.transaction 不支持异步回调，请先完成异步 I/O 再提交事务。');
  }
  return value;
}
export const now = () => new Date().toISOString();
export const id = (prefix = '') => prefix + randomUUID();
export const hash = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
/** A durable manifest is an index of what a request contained, not a copy of the prompt.
 *  The rendered messages are rebuilt on demand, provider-private continuation must never be
 *  written to disk, and the item bodies are the largest records in the database. */
const MANIFEST_ITEM_TEXT_LIMIT = 600;
export function storableManifest(manifest: ContextManifest): ContextManifest {
  const {stageDraft:_stage,prefixEntryEnds:_ends,...publicManifest}=manifest;
  return { ...publicManifest, messages: [],
    items: manifest.items.map(item => {
      let text = item.text;
      if (item.category === 'current_protocol') {
        try { const value: unknown = JSON.parse(text);
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const record = value as Record<string, unknown>; delete record.responseItems; delete record.reasoningContent; text = JSON.stringify(record);
          }
        } catch { /* Non-protocol source remains visible. */ }
      }
      return { ...item, text: text.length > MANIFEST_ITEM_TEXT_LIMIT
        ? `${text.slice(0, MANIFEST_ITEM_TEXT_LIMIT)}…[仅保留前 ${MANIFEST_ITEM_TEXT_LIMIT} 字符，原 ${text.length} 字符]` : text };
    }) };
}
export function emptyState(): AppSnapshot {
  return { schemaVersion: 4, publicRevision: 0, canvasVersionProtocol:{version:1},graph: null, graphRevision: 0, canvasGraphReferences: {}, sessionReferences: {}, sessions: [], workspaces: [], inheritanceEdges: [], snapshots: [],
    tasks: [], messages: [], steps: [], changes: [], reviewChanges: [], toolCalls: [], artifacts: [], canvasSources: [], contextManifests: [], events: [], presentationParts: [], userNotePages: [], userNoteDirectories: [], chatTurnBookmarks: [],
    provider: { ...DEFAULT_PROVIDER }, soundSettings: { ...DEFAULT_SOUND_SETTINGS }, personalizationSettings: { ...DEFAULT_PERSONALIZATION }, credentialConfigured: false, setupCompleted: false, lastSeq: 0 };
}

/** What one committed transaction changed: the UI applies this instead of a whole new snapshot. */
export interface RepositoryUpdate {
  lastSeq: number;
  publicRevision: number;
  records: Array<{ collection: Collection; id: string; record?: unknown }>;
  meta: Record<string, unknown>;
  canvasSources?: CanvasSource[];
  resyncRequired?: boolean;
}
export interface Repository {
  subscribe(listener: (update: RepositoryUpdate) => void): () => void;
}/** Values the renderer may receive: provider continuation and private reasoning never leave here. */
export function publicRecord(collection: string, record: unknown): unknown {
  // A missing record is a deletion marker. Preserve it so JSON omits the body
  // and the renderer removes the row instead of trying to redact its fields.
  if (record === undefined) return undefined;
  if (collection === 'contextManifests') return undefined;
  if (collection === 'artifacts') {
    const { chunks, ...rest } = record as import('../domain').Artifact;
    return { ...structuredClone(rest), chunkCount: chunks.length || rest.chunkCount || 0, chunks: [] };
  }
  if (collection === 'snapshots') {
    const snap = record as import('../domain').MemorySnapshot;
    const { artifacts, ...rest } = snap;
    return {
      ...structuredClone(rest),
      ...(artifacts ? { artifacts: artifacts.map(a => publicRecord('artifacts', a) as import('../domain').Artifact) } : {}),
    };
  }
  if (collection === 'workspaces') {
    const {
      promptFork: _pf, readRetention: _rr, minimalWebReads: _mw, frozenReads: _fr, observations: _obs,
      canvasSeen: _cs, seenSourceVersions: _sv, lastSeenGraphRev: _gr, contextStage, ...rest
    } = record as Record<string, unknown>;
    const copy = structuredClone(rest);
    if (contextStage && typeof contextStage === 'object') {
      const { entries: _e, lastRequest: _lr, frozenReadDrafts: _fd, ...stageRest } = contextStage as Record<string, unknown>;
      copy.contextStage = { ...structuredClone(stageRest), entries: [] };
    }
    return copy;
  }
  if (collection === 'tasks') {
    const { stepBaseSeen: _sb, responseReadHashes: _rrh, readHashes: _rh, nodeReadEvidence: _nre, checkpoint, ...rest } = record as Record<string, unknown>;
    const copy = structuredClone(rest);
    if (checkpoint && typeof checkpoint === 'object') {
      const { protocol: _p, ...cpRest } = checkpoint as Record<string, unknown>;
      copy.checkpoint = { ...structuredClone(cpRest), protocol: [] };
    }
    return copy;
  }
  return structuredClone(record);
}
/** Graph data, receipts, checkpoints and events share one SQLite commit boundary. */
export class Repository {
  readonly db: DatabaseSync;
  readonly cold: ColdSourceStore;
  state: AppSnapshot;
  publicRevision = 0;
  private listeners = new Set<(update: RepositoryUpdate) => void>();
  private active?: RepositoryTransaction;
  private readonly rows = new RepositoryRows();
  private readonly audit: boolean;
  private readonly stored = new Map<string, string>();
  credential = '';
  /** Private host-only connection; excluded from state, exports, and event payloads. */
  summaryConnection?: { provider: import('../domain').ProviderConfig; credential?: string };
  webConnection?: import('./webTools').WebConnection;
  artifactDirectory?: string;
  private readonly ownerToken = randomUUID();
  private closed = false;
  /** Where this state lives, so a caller can copy it for an offline look at durable data. */
  readonly location: string;
  constructor(path: string, options: { artifactDirectory?: string; audit?: boolean } = {}) {
    this.audit = options.audit ?? process.env.TUJI_TX_AUDIT === '1';
    this.artifactDirectory = options.artifactDirectory;
    this.location = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));');
    // A process-local state cache has exactly one writer. Claim ownership under
    // SQLite's lock, so a second desktop/browser service cannot lose updates.
    try {
      this.db.exec('BEGIN IMMEDIATE');
      this.db.exec('CREATE TABLE IF NOT EXISTS node_figures(digest TEXT PRIMARY KEY, source TEXT NOT NULL)');
      const row = this.db.prepare("SELECT body FROM metadata WHERE key='runtime_owner'").get();
      if (row) {
        const owner = JSON.parse(String(row.body)) as { pid: number };
        let alive = true;
        try { process.kill(owner.pid, 0); } catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
        if (alive) throw new Error('此数据目录已有本地服务在运行，请连接现有服务或使用另一数据目录。');
      }
      this.db.prepare("INSERT INTO metadata(key,body) VALUES('runtime_owner',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify({ pid: process.pid, token: this.ownerToken }));
      this.db.exec('COMMIT');
    } catch (cause) { try { this.db.exec('ROLLBACK'); } catch { /* Claim may not have begun. */ } this.db.close(); throw cause; }
    try {
      runDefaultSchemaMigrations(this.db, path, options.artifactDirectory);
      this.cold = new ColdSourceStore(this.db);
    } catch (cause) {
      this.db.prepare("DELETE FROM metadata WHERE key='runtime_owner' AND json_extract(body,'$.token')=?").run(this.ownerToken);this.db.close();throw cause;
    }
    this.state = emptyState();
    for (const row of this.db.prepare('SELECT key,body FROM metadata').all()) {
      const key = String(row.key) as Metadata;
      if (!metadata.includes(key)) continue;
      const body = String(row.body);
      this.stored.set(`meta:${key}`, body);
      Object.assign(this.state, { [key]: JSON.parse(body) });
    }
    this.state.schemaVersion = CURRENT_SCHEMA_VERSION;
    this.state.personalizationSettings = normalizePersonalizationSettings(this.state.personalizationSettings);
    // Existing configured profiles retain their setup; a former empty default receives DeepSeek defaults.
    if (!this.stored.has('meta:setupCompleted')) {
      this.state.setupCompleted = this.stored.has('meta:provider') && Boolean(this.state.provider.model);
      if (!this.state.provider.model) this.state.provider = { ...DEFAULT_PROVIDER };
    }
    for (const row of this.db.prepare('SELECT kind,id,body FROM records ORDER BY rowid').all()) {
      const kind = String(row.kind) as Collection;
      if (!collections.includes(kind)) continue;
      const record = JSON.parse(String(row.body));
      this.state[kind]!.push(record as never);
      this.rows.append(kind, record);
      this.stored.set(`${kind}:${String(row.id)}`, String(row.body));
    }
    if(!this.stored.has('meta:canvasVersionProtocol')&&(this.state.tasks.length||this.state.messages.length||this.state.snapshots.length||this.state.workspaces.some(w=>w.contextStage||w.summaries?.length)))delete this.state.canvasVersionProtocol;
    // Only profiles saved before presets existed migrate. Later user choices survive restart.
    if (this.state.provider.contextPresetTokens === undefined) this.state.provider.contextPresetTokens = DEFAULT_CONTEXT_PRESET;
    // Materialize normalized legacy defaults once, before establishing the audit baseline.
    try {
      const defaults = metadata.map(key => [key, metadataBody(this.state, key)] as const)
        .filter(([key, body]) => this.stored.get(`meta:${key}`) !== body);
      if (defaults.length) {
        this.db.exec('BEGIN IMMEDIATE');
        const putMeta = this.db.prepare('INSERT INTO metadata(key,body) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body');
        for (const [key, body] of defaults) { putMeta.run(key, body); this.stored.set(`meta:${key}`, body); }
        this.db.exec('COMMIT');
      }
    } catch (cause) {
      try { this.db.exec('ROLLBACK'); } catch { /* Initialization may have failed before BEGIN. */ }
      try { this.close(); } catch { /* Preserve the initialization failure. */ }
      throw cause;
    }
    // Root replacement and cursor assignments remain usable with the one-argument callback.
    this.trackRoot('graph');
    this.trackRoot('graphRevision');
    this.trackRoot('lastSeq');
    // Include the live capability in detached context previews without persisting host credentials.
    Object.defineProperty(this.state, 'webCapabilityAvailable', {
      enumerable: true,
      get: () => webCapabilityAvailable(this.state.provider, usableCredential(this.credential), webConnectionHasCredential(this.webConnection)),
    });
    liveRepositoryStates.add(this.state);
  }
  private trackRoot<K extends 'graph' | 'graphRevision' | 'lastSeq'>(key: K) {
    let value = this.state[key];
    Object.defineProperty(this.state, key, {
      enumerable: true,
      get: () => value,
      set: (next: AppSnapshot[K]) => {
        if (next === value) return;
        const before = value;
        this.active?.trackMeta(key, () => () => { value = before; });
        value = next;
      },
    });
  }

  get tx() {
    if (!this.active) throw new Error('Repository writes require a transaction');
    return this.active;
  }

  afterCommit(effect: () => void) {
    if (this.active) this.active.afterCommit(effect);
    else effect();
  }

  subscribe(listener: (update: RepositoryUpdate) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  markColdMutation() {
    if (this.active) { this.active.markColdMutation(); return; }
    this.publicRevision++;
    const update: RepositoryUpdate = {
      lastSeq: this.state.lastSeq,
      publicRevision: this.publicRevision,
      records: [],
      meta: {},
      canvasSources: this.cold.listCanvasSources(),
    };
    for (const listener of this.listeners) { try { listener(update); } catch { /* UI reconnects from durable seq. */ } }
  }
  /** Synchronous actions register updates with tx. One-argument actions can use repo.tx. */
  transaction<T>(action: (state: AppSnapshot, tx: RepositoryTransaction) => T): T {
    const active = this.active;
    if (active) {
      this.db.exec('SAVEPOINT repository_nested');
      active.begin();
      try {
        const result = synchronous(action(this.state, active));
        this.db.exec('RELEASE repository_nested');
        active.release();
        return result;
      } catch (cause) {
        try { this.db.exec('ROLLBACK TO repository_nested; RELEASE repository_nested'); }
        finally { active.rollback(); }
        throw cause;
      }
    }
    if (this.audit) this.auditState('entry');
    const beforeGraph = this.state.graph, beforeSeq = this.state.lastSeq;
    const tx = new RepositoryTransaction(this.state, this.rows);
    const written: RepositoryUpdate['records'] = [];
    const meta = new Map<string, unknown>();
    const storedUndo = new Map<string, string | undefined>();
    const updateStored = (key: string, prior: string | undefined, body?: string) => {
      storedUndo.set(key, prior);
      if (body === undefined) this.stored.delete(key); else this.stored.set(key, body);
    };
    let result!: T;
    this.db.exec('BEGIN IMMEDIATE');
    this.active = tx;
    activeRepositoryTransactions.set(this.state, tx);
    try {
      result = synchronous(action(this.state, tx));
      if (!this.db.isTransaction) throw new Error('SQLite transaction ended before repository commit');
      if (beforeGraph !== this.state.graph) {
        const events = [...tx.records.get('events')?.keys() ?? []]
          .flatMap(id => {
            const event = this.rows.get('events', id);
            return event && event.globalSeq > beforeSeq ? [event] : [];
          });
        const committed=events.find(e=>e.type==='changes.committed');
        const actor=events.some(e=>e.type==='graph.document_replaced')?'system':
          events.some(e=>e.type.includes('revert')||e.payload.action==='revert')?'review_revert':
          committed?'ai':events.some(e=>e.type==='graph.user_committed'||e.type==='graph.user_history_applied')?'user':'system';
        const layoutOnly=events.some(e=>e.type==='layout.committed'||e.type==='graph.user_committed'&&['moveBlock','toggleCollapse'].includes(String(e.payload.commandType)));
        if (!layoutOnly) recordCanvasChanges(this.state, beforeGraph, actor, committed?.taskId ? this.rows.get('tasks', committed.taskId) : undefined);
      }
      tx.syncScopes();
      if (presentationCollections.some(kind => tx.records.has(kind))) capturePresentation(this.state, tx);
      if (tx.meta.size) {
        const putMeta = this.db.prepare('INSERT INTO metadata(key,body) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body');
        for (const key of tx.meta) {
          if (key === 'graph' && beforeGraph === this.state.graph) continue;
          const body = metadataBody(this.state, key), cacheKey = `meta:${key}`, prior = this.stored.get(cacheKey);
          if (body === prior) continue;
          putMeta.run(key, body);
          updateStored(cacheKey, prior, body);
          meta.set(key, this.state[key]);
        }
      }
      if (tx.records.size) {
        const put = this.db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body');
        const remove = this.db.prepare('DELETE FROM records WHERE kind=? AND id=?');
        for (const [kind, changes] of tx.records) {
          // A remove followed by an insert can move a row to the end of its collection.
          const rows = [...changes].map(([id, before]) => ({ id, before, slot: this.rows.slot(kind, id) }));
          rows.sort((a, b) => (a.slot?.order ?? 0) - (b.slot?.order ?? 0));
          for (const { id, before, slot } of rows) {
            const record = slot?.row;
            if (record && record.id !== id) throw new Error(`Cannot change repository record ID ${kind}:${id}`);
            const key = `${kind}:${id}`, prior = this.stored.get(key);
            const body = record === undefined ? undefined : JSON.stringify(record);
            const reinserted = slot && before && before.slot !== slot;
            if (body === prior && !reinserted) continue;
            if (body === undefined || reinserted) remove.run(kind, id);
            if (body !== undefined) put.run(kind, id, body);
            updateStored(key, prior, body);
            if (reinserted) written.push({ collection: kind, id });
            written.push({ collection: kind, id, record });
          }
        }
      }
      // Check the flushed shadow before COMMIT, while a failed audit can still roll SQLite back.
      if (this.audit) this.auditState('commit');
      this.db.exec('COMMIT');
    } catch (cause) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
      tx.rollback();
      for (const [key, prior] of storedUndo) {
        if (prior === undefined) this.stored.delete(key); else this.stored.set(key, prior);
      }
      this.active = undefined;
      if (this.audit) this.restoreAuditBaseline();
      throw cause;
    } finally {
      activeRepositoryTransactions.delete(this.state);
      this.active = undefined;
    }
    const { afterCommit, beforePublish, coldMutated } = tx.finish();
    if (this.audit) this.auditState('committed');
    for (const effect of beforePublish) effect();
    this.publish(written, meta, coldMutated);
    for (const effect of afterCommit) effect();
    return result;
  }

  private auditState(phase: 'entry' | 'commit' | 'committed') {
    const mismatch = (key: string): never => { throw new Error(`Repository transaction audit (${phase}): ${key}`); };
    for (const key of metadata) if (metadataBody(this.state, key) !== this.stored.get(`meta:${key}`)) mismatch(`meta:${key}`);
    let count = 0;
    for (const kind of collections) {
      const rows = this.state[kind] ?? [];
      if (rows.length !== this.rows.count(kind)) mismatch(kind);
      let order = 0;
      for (const row of rows) {
        const key = `${kind}:${row.id}`, slot = this.rows.slot(kind, row.id);
        if (!slot || slot.row !== row || slot.order <= order || JSON.stringify(row) !== this.stored.get(key)) mismatch(key);
        order = slot!.order;
        count++;
      }
    }
    let storedCount = 0;
    for (const key of this.stored.keys()) if (!key.startsWith('meta:')) storedCount++;
    if (count !== storedCount) mismatch('stored record count');
  }

  /** Debug recovery for writes that bypassed the journal inside the failed action. */
  private restoreAuditBaseline() {
    const matches = (serialize: () => string, body: string) => {
      try { return serialize() === body; } catch { return false; }
    };
    for (const key of metadata) {
      const body = this.stored.get(`meta:${key}`)!;
      if (!matches(() => metadataBody(this.state, key), body)) Object.assign(this.state, { [key]: JSON.parse(body) });
    }
    for (const kind of collections) {
      const slots = this.rows.ordered(kind);
      const rows = this.state[kind] ?? [];
      if (rows.length !== slots.length || slots.some((slot, index) => rows[index] !== slot.row)) {
        Object.assign(this.state, { [kind]: slots.map(slot => slot.row) });
      }
      for (const { id, row } of slots) {
        const body = this.stored.get(`${kind}:${id}`)!;
        if (!matches(() => JSON.stringify(row), body)) {
          restoreObject(row, JSON.parse(body));
          if (kind === 'events') this.rows.invalidateEventHead((row as WorkspaceEvent).workspaceId);
        }
      }
    }
  }

  private publish(written: RepositoryUpdate['records'], meta: Map<string, unknown>, coldChanged: boolean) {
    try {
      const publicRecords = written
        .filter(r => r.collection !== 'contextManifests')
        .map(r => ({
          collection: r.collection,
          id: r.id,
          ...(r.record === undefined ? {} : { record: publicRecord(r.collection, r.record) }),
        }));
      const detachedMeta = structuredClone(Object.fromEntries([...meta].filter(([k])=>k!=='canvasChangelog'&&k!=='oldestChangelogRev')));
      if (written.some(({ collection, record }) => collection === 'events' && (record as WorkspaceEvent | undefined)?.type === 'settings.updated')) {
        Object.assign(detachedMeta, this.connectionSnapshot());
      }
      if (!publicRecords.length && !meta.size && !coldChanged) return;
      this.publicRevision++;
      const update: RepositoryUpdate = {
        lastSeq: this.state.lastSeq,
        publicRevision: this.publicRevision,
        records: publicRecords,
        meta: detachedMeta,
        ...(coldChanged ? { canvasSources: this.cold.listCanvasSources() } : {}),
      };
      for (const listener of this.listeners) { try { listener(update); } catch { /* UI reconnects from durable seq. */ } }
    } catch {
      this.publicRevision++;
      const fallback: RepositoryUpdate = { lastSeq: this.state.lastSeq, publicRevision: this.publicRevision, records: [], meta: {}, resyncRequired: true };
      for (const listener of this.listeners) { try { listener(fallback); } catch { /* ignore */ } }
    }
  }
  event(workspaceId: string, type: string, payload: Record<string, unknown> = {}, taskId?: string, stepId?: string): WorkspaceEvent {
    const tx = this.active;
    if (!tx) throw new Error('Events must be appended inside the state transaction');
    const seq = 1 + this.rows.eventHead(workspaceId);
    const body = structuredClone(payload);
    const event = { id: id('event:'), seq, globalSeq: ++this.state.lastSeq, workspaceId, taskId, stepId, type, payload: body, createdAt: now() };
    return tx.add('events', event);
  }
  private connectionSnapshot() {
    return {
      credentialConfigured: usableCredential(this.credential),
      webCapabilityAvailable: this.state.webCapabilityAvailable === true,
      webCredentialConfigured: webConnectionHasCredential(this.webConnection),
      webSearchBaseUrl: this.webConnection?.baseUrl ?? DEFAULT_WEB_BASE_URL,
    };
  }
  publicSnapshot(includeArtifactBodies = false): AppSnapshot {
    // Project heavy server-only fields out BEFORE cloning so startup never clones
    // megabytes of contextManifests, frozenReads, observations, or read hashes.
    const { canvasChangelog: _cl, oldestChangelogRev: _oc, contextManifests: _cm, workspaces, tasks, artifacts, snapshots, ...rest } = this.state;
    const state = {
      ...structuredClone(rest),
      publicRevision: this.publicRevision,
      canvasSources: this.cold.listCanvasSources(),
      contextManifests: [],
      workspaces: workspaces.map(w => publicRecord('workspaces', w) as AppSnapshot['workspaces'][number]),
      tasks: tasks.map(t => publicRecord('tasks', t) as AppSnapshot['tasks'][number]),
      artifacts: includeArtifactBodies
        ? structuredClone(artifacts)
        : artifacts.map(a => publicRecord('artifacts', a) as import('../domain').Artifact),
      snapshots: includeArtifactBodies
        ? structuredClone(snapshots)
        : snapshots.map(s => publicRecord('snapshots', s) as import('../domain').MemorySnapshot),
      ...this.connectionSnapshot(),
    } as AppSnapshot;
    return state;
  }
  close() {
    if (this.closed) return;
    try {
      this.db.prepare("DELETE FROM metadata WHERE key='runtime_owner' AND json_extract(body,'$.token')=?").run(this.ownerToken);
    } finally {
      this.db.close(); this.closed = true;
    }
  }
}
