import type { AppSnapshot } from '../domain';

export const collections = ['sessions', 'workspaces', 'inheritanceEdges', 'snapshots', 'tasks', 'messages', 'steps',
  'changes', 'reviewChanges', 'toolCalls', 'artifacts', 'contextManifests', 'events', 'presentationParts', 'userNotePages', 'userNoteDirectories', 'chatTurnBookmarks'] as const;
export const metadata = ['schemaVersion', 'canvasVersionProtocol', 'graph', 'graphRevision', 'canvasChangelog',
  'oldestChangelogRev', 'canvasGraphReferences', 'canvasReviewStates', 'presentationAutoFocus', 'sessionReferences',
  'contextRetention', 'provider', 'attachmentLimits', 'soundSettings', 'personalizationSettings', 'setupCompleted',
  'lastSeq', 'desktopTemporarySequence'] as const;

export type Collection = typeof collections[number];
export type Metadata = typeof metadata[number];
type MutableMetadata = Exclude<Metadata, 'graph' | 'graphRevision' | 'lastSeq'>;
export type RepositoryRecord<K extends Collection> = NonNullable<AppSnapshot[K]>[number];
type Row = RepositoryRecord<Collection>;
type TaskCollection = 'messages' | 'toolCalls' | 'presentationParts';
export const presentationCollections = ['tasks', 'messages', 'toolCalls', 'presentationParts'] as const;

interface Slot {
  id: string;
  row: Row;
  order: number;
  scope?: string;
}

const scopeOf = (kind: Collection, row: Row) => {
  if (kind === 'events') return (row as RepositoryRecord<'events'>).workspaceId;
  if (kind === 'messages' || kind === 'toolCalls' || kind === 'presentationParts') return (row as RepositoryRecord<TaskCollection>).taskId;
};

/** Index rows once, preserving their insertion order across savepoint rollbacks. */
export class RepositoryRows {
  private readonly byId = new Map(collections.map(kind => [kind, new Map<string, Slot>()]));
  private readonly scopes = new Map<Collection, Map<string, Set<Slot>>>();
  private readonly eventHeads = new Map<string, number>();
  private order = 0;

  slot(kind: Collection, id: string) { return this.byId.get(kind)!.get(id); }
  get<K extends Collection>(kind: K, id: string) { return this.slot(kind, id)?.row as RepositoryRecord<K> | undefined; }
  count(kind: Collection) { return this.byId.get(kind)!.size; }
  ordered(kind: Collection) { return [...this.byId.get(kind)!.values()].sort((a, b) => a.order - b.order); }

  append(kind: Collection, row: Row) {
    const slot = { id: row.id, row, order: ++this.order, scope: scopeOf(kind, row) };
    this.insert(kind, slot);
    return slot;
  }

  insert(kind: Collection, slot: Slot) {
    this.byId.get(kind)!.set(slot.id, slot);
    this.link(kind, slot);
  }

  remove(kind: Collection, slot: Slot) {
    this.byId.get(kind)!.delete(slot.id);
    this.unlink(kind, slot);
  }

  private link(kind: Collection, slot: Slot) {
    if (slot.scope === undefined) return;
    let groups = this.scopes.get(kind);
    if (!groups) this.scopes.set(kind, groups = new Map());
    let group = groups.get(slot.scope);
    if (!group) groups.set(slot.scope, group = new Set());
    group.add(slot);
    if (kind === 'events') {
      const seq = (slot.row as RepositoryRecord<'events'>).seq;
      const head = this.eventHeads.get(slot.scope);
      if (head !== undefined || group.size === 1) this.eventHeads.set(slot.scope, Math.max(head ?? 0, seq));
    }
  }

  private unlink(kind: Collection, slot: Slot) {
    if (slot.scope === undefined) return;
    const groups = this.scopes.get(kind)!, group = groups.get(slot.scope)!;
    group.delete(slot);
    if (!group.size) groups.delete(slot.scope);
    if (kind === 'events' && (!group.size || this.eventHeads.get(slot.scope) === (slot.row as RepositoryRecord<'events'>).seq)) {
      this.eventHeads.delete(slot.scope);
    }
  }

  setScope(kind: Collection, slot: Slot, scope?: string) {
    this.unlink(kind, slot);
    slot.scope = scope;
    this.link(kind, slot);
  }

  byTask<K extends TaskCollection>(kind: K, taskId: string): RepositoryRecord<K>[] {
    const group = this.scopes.get(kind)?.get(taskId);
    return group ? [...group].sort((a, b) => a.order - b.order).map(slot => slot.row as RepositoryRecord<K>) : [];
  }

  eventHead(workspaceId: string) {
    const cached = this.eventHeads.get(workspaceId);
    if (cached !== undefined) return cached;
    let head = 0;
    const group = this.scopes.get('events')?.get(workspaceId);
    if (group) {
      for (const slot of group) head = Math.max(head, (slot.row as RepositoryRecord<'events'>).seq);
      this.eventHeads.set(workspaceId, head);
    }
    return head;
  }

  invalidateEventHead(workspaceId: string) { this.eventHeads.delete(workspaceId); }
}

interface BeforeRecord { row: Row; slot: Slot }
const newFrame = () => ({
  records: new Map<Collection, Map<string, BeforeRecord | undefined>>(),
  meta: new Set<Metadata>(),
  undo: [] as Array<() => void>,
  afterCommit: [] as Array<() => void>,
  beforePublish: [] as Array<() => void>,
  coldMutated: false,
});

export function restoreObject(target: object, before: object) {
  restoreDescriptors(target, Object.getOwnPropertyDescriptors(before));
}

function restoreDescriptors(target: object, properties: PropertyDescriptorMap) {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
  Object.defineProperties(target, properties);
}

/** Preserve nested objects a surrounding transaction may still hold after a failed savepoint. */
function savepointRestore(target: object, before: object) {
  const visited = new Set<object>(), restore: Array<() => void> = [];
  const capture = (original: object, image: object) => {
    if (visited.has(original) || Object.isFrozen(original)) return;
    visited.add(original);
    const descriptors = Object.getOwnPropertyDescriptors(image);
    for (const [key, property] of Object.entries(descriptors)) {
      const child = (original as Record<string, unknown>)[key];
      if (Array.isArray(child) || child && typeof child === 'object' && Object.getPrototypeOf(child) === Object.prototype) {
        capture(child, property.value);
        property.value = child;
      }
    }
    restore.push(() => restoreDescriptors(original, descriptors));
  };
  capture(target, before);
  return () => { for (const restoreObject of restore) restoreObject(); };
}

/** Shared by nested actions. Each savepoint has its own first-write images and undo log. */
export class RepositoryTransaction {
  private frames = [newFrame()];
  constructor(private readonly state: AppSnapshot, readonly rows: RepositoryRows) {}

  private get frame() {
    const frame = this.frames.at(-1);
    if (!frame) throw new Error('Repository transaction has ended');
    return frame;
  }
  get records() { return this.frame.records; }
  get meta() { return this.frame.meta; }
  markColdMutation() { this.frame.coldMutated = true; }
  /** Install derived in-memory state before notifying subscribers. These effects must not write to the repository. */
  afterCommit(effect: () => void, phase: 'beforePublish' | 'afterPublish' = 'afterPublish') {
    this.frame[phase === 'beforePublish' ? 'beforePublish' : 'afterCommit'].push(effect);
  }

  finish() {
    const { afterCommit, beforePublish, coldMutated } = this.frames.pop()!;
    return { afterCommit, beforePublish, coldMutated };
  }

  begin() { this.frames.push(newFrame()); }
  release() {
    const nested = this.frames.pop()!, outer = this.frame;
    for (const [kind, records] of nested.records) {
      const changes = this.changes(kind);
      for (const [id, before] of records) if (!changes.has(id)) changes.set(id, before);
    }
    for (const key of nested.meta) outer.meta.add(key);
    for (const undo of nested.undo) outer.undo.push(undo);
    for (const effect of nested.afterCommit) outer.afterCommit.push(effect);
    for (const effect of nested.beforePublish) outer.beforePublish.push(effect);
    outer.coldMutated ||= nested.coldMutated;
  }

  rollback() {
    const { undo } = this.frames.pop()!;
    for (let i = undo.length - 1; i >= 0; i--) undo[i]();
  }

  private changes(kind: Collection) {
    let changes = this.records.get(kind);
    if (!changes) this.records.set(kind, changes = new Map());
    return changes;
  }

  before<K extends Collection>(kind: K, row: RepositoryRecord<K>): RepositoryRecord<K> | undefined {
    const changes = this.records.get(kind);
    return changes?.has(row.id) ? changes.get(row.id)?.row as RepositoryRecord<K> | undefined : row;
  }

  /** Register an existing record before the first in-place write at this savepoint. */
  touch<K extends Collection>(kind: K, row: RepositoryRecord<K>): RepositoryRecord<K> {
    const slot = this.rows.slot(kind, row.id);
    if (slot?.row !== row) throw new Error(`Repository transaction requires a live ${kind} record (${row.id})`);
    const changes = this.changes(kind);
    if (!changes.has(row.id)) {
      const before = structuredClone(row);
      changes.set(row.id, { row: before, slot });
      const restore = this.restoreBefore(row, before);
      this.frame.undo.push(() => {
        restore();
        if (kind === 'events') this.rows.invalidateEventHead((row as RepositoryRecord<'events'>).workspaceId);
      });
    }
    if (kind === 'events') this.rows.invalidateEventHead((row as RepositoryRecord<'events'>).workspaceId);
    return row;
  }

  add<K extends Collection>(kind: K, row: RepositoryRecord<K>): RepositoryRecord<K> {
    if (this.rows.slot(kind, row.id)) throw new Error(`Duplicate repository record ${kind}:${row.id}`);
    const changes = this.changes(kind);
    if (!changes.has(row.id)) changes.set(row.id, undefined);
    const old = this.state[kind], rows = old ?? [];
    const present = Object.hasOwn(this.state, kind);
    if (!old) Object.assign(this.state, { [kind]: rows });
    const slot = this.rows.append(kind, row);
    (rows as Row[]).push(row);
    this.frame.undo.push(() => {
      (rows as Row[]).pop();
      if (!present) Reflect.deleteProperty(this.state, kind);
      else if (!old) Object.assign(this.state, { [kind]: old });
      this.rows.remove(kind, slot);
    });
    return row;
  }

  removeWhere<K extends Collection>(kind: K, predicate: (row: RepositoryRecord<K>) => boolean) {
    const original = this.state[kind] as RepositoryRecord<K>[] | undefined;
    if (!original?.length) return;
    const remaining: RepositoryRecord<K>[] = [], removed: Slot[] = [];
    for (const row of original) {
      if (!predicate(row)) { remaining.push(row); continue; }
      const slot = this.rows.slot(kind, row.id)!;
      removed.push(slot);
    }
    if (!removed.length) return;
    const changes = this.changes(kind);
    this.frame.undo.push(() => {
      Object.assign(this.state, { [kind]: original });
      for (const slot of removed) this.rows.insert(kind, slot);
    });
    for (const slot of removed) {
      if (!changes.has(slot.id)) changes.set(slot.id, { row: structuredClone(slot.row), slot });
      this.rows.remove(kind, slot);
    }
    Object.assign(this.state, { [kind]: remaining });
  }

  trackMeta(key: Metadata, undo: () => () => void) {
    if (this.meta.has(key)) return;
    this.frame.undo.push(undo());
    this.meta.add(key);
  }

  /** Register metadata before editing it or replacing an optional value. */
  touchMeta(key: MutableMetadata) {
    this.trackMeta(key, () => {
      const original = this.state[key], present = Object.hasOwn(this.state, key);
      const before = structuredClone(original);
      const restore = original && typeof original === 'object' ? this.restoreBefore(original, before as object) : undefined;
      return () => {
        restore?.();
        if (present) Object.assign(this.state, { [key]: original });
        else Reflect.deleteProperty(this.state, key);
      };
    });
  }

  private restoreBefore(target: object, before: object) {
    return this.frames.length > 1 ? savepointRestore(target, before) : () => restoreObject(target, before);
  }

  syncScopes() {
    for (const [kind, records] of this.records) {
      for (const id of records.keys()) {
        const slot = this.rows.slot(kind, id);
        if (!slot) continue;
        const before = slot.scope, scope = scopeOf(kind, slot.row);
        if (before !== scope) {
          this.rows.setScope(kind, slot, scope);
          this.frame.undo.push(() => this.rows.setScope(kind, slot, before));
        }
      }
    }
  }
}

/** Helpers shared with detached previews only register writes against live state. */
export const activeRepositoryTransactions = new WeakMap<AppSnapshot, RepositoryTransaction>();
export const liveRepositoryStates = new WeakSet<AppSnapshot>();

export function transactionFor(state: AppSnapshot) {
  const tx = activeRepositoryTransactions.get(state);
  if (!tx && liveRepositoryStates.has(state)) throw new Error('Repository writes require a transaction');
  return tx;
}
