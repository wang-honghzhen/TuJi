import { isDeepStrictEqual } from 'node:util';
import { getCanvasMembership } from '@/v3/hierarchyIndex';
import { prunePresentationPlacements } from '@/v3/presentationLayout';
import { validateRegionLayout } from '@/v3/regionLayout';
import { validateStructure } from '@/v3/storage';
import type { GraphEdge, GraphState } from '@/v3/types';
import type { GraphPatch } from '../domain';
import { protectReviewWrites } from './changeReview';
import { graphDiff } from './graph';
import { activePlacementProtection } from './manualLayout';
import { id, now, type Repository, type RepositoryTransaction } from './repository';
import { reconcileSessionRoots } from './sessions';

const HISTORY_LIMIT = 30;
const DRAG_INTERVAL_MS = 1200;
const undoableCommands = new Set([
  'createNode', 'createSubgraph', 'createEdge', 'updateNodeText', 'updateSubgraphText', 'updateDocumentText',
  'setNodeFigure', 'patchNodeContent', 'updateNodeDesign', 'updateDesignNode', 'updateEdge', 'reconnectEdge', 'deleteNode',
  'deleteEdge', 'deleteSubgraph', 'moveBlock', 'move', 'moveCanvasItems', 'reparentContent', 'duplicate',
  'importDocument', 'removeDocument', 'deleteDocument', 'layout.apply',
]);
const barriers = new Set(['replaceDocument', 'convertDocumentToLocalSubgraph', 'registerDocument', 'destroyDocument', 'clearCanvas']);
const memberLists = new Set(['childIds', 'childNodeIds', 'childDocumentIds', 'nodeReferenceIds', 'memberIds', 'subjectIds']);
const edgeTopology = new Set(['sourceNodeId', 'targetNodeId', 'relationKind', 'directed', 'membershipFor', 'removed']);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const fieldValue = (value: unknown, key: string) => isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

function sameFieldValue(a: unknown, b: unknown): boolean {
  if (isDeepStrictEqual(a, b)) return true;
  // A normalized graph and its JSON clone can represent an unset optional
  // field differently. They still describe the same value.
  return isObject(a) && isObject(b) && [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .every(key => sameFieldValue(fieldValue(a, key), fieldValue(b, key)));
}

type Collection = GraphPatch['collection'];
type Direction = 'undo' | 'redo';
interface FieldChange {
  collection: Collection;
  id: string;
  path: string[];
  before: unknown;
  after: unknown;
  members?: string[];
}
interface Drag { id: string; parentId: string; at: number }
interface Writes {
  fields: FieldChange[];
  refs: Set<string>;
  scope: Set<string>;
  identities: Set<string>;
  topology: Set<string>;
  placements: Set<string>;
}
interface Entry extends Writes { drag?: Drag }
interface HistoryRequest { canvasId: string; operationId?: string; expectedEpoch?: number }
interface HistoryResult { ok: true; applied: boolean; graphRevision: number; epoch: number }

const placementField = (path: string[]) => path[0] === 'placements' || path[0] === 'presentationPlacements';
const directoryField = (field: FieldChange) => field.collection === 'canvases' && field.path[0] === 'directories';
const volatile = (collection: Collection, path: string[]) =>
  collection === 'canvases' && (path[0] === 'collapsed' || path.length === 1 && path[0] === 'updatedAt')
  || collection === 'documents' && (path.length === 1 && path[0] === 'rev'
    || path.length === 2 && path[0] === 'metadata' && path[1] === 'updatedAt');

function diffFields(collection: Collection, id: string, before: unknown, after: unknown): FieldChange[] {
  const fields: FieldChange[] = [];
  const walk = (a: unknown, b: unknown, path: string[]) => {
    if (volatile(collection, path) || isDeepStrictEqual(a, b)) return;
    const key = path.at(-1) ?? '';
    if (memberLists.has(key) && (a === undefined || Array.isArray(a)) && (b === undefined || Array.isArray(b))) {
      const old = (a ?? []) as string[], next = (b ?? []) as string[];
      const oldMembers = new Set(old), nextMembers = new Set(next);
      // Changes to distinct members can coexist. Treat a reorder of existing
      // siblings as a write to the whole list so we can restore their order exactly.
      if (isDeepStrictEqual(old.filter(ref => nextMembers.has(ref)), next.filter(ref => oldMembers.has(ref)))) {
        const members = [...old.filter(ref => !nextMembers.has(ref)), ...next.filter(ref => !oldMembers.has(ref))];
        if (members.length) fields.push({ collection, id, path, before: a, after: b, members });
        return;
      }
    }
    if ((isObject(a) && isObject(b) && !placementField(path) && !(collection === 'nodes' && path[0] === 'figure')) || (path.length === 1 && placementField(path))) {
      const left = isObject(a) ? a : {}, right = isObject(b) ? b : {};
      for (const part of new Set([...Object.keys(left), ...Object.keys(right)]))
        walk(fieldValue(left, part), fieldValue(right, part), [...path, part]);
      return;
    }
    if (!sameFieldValue(a, b)) fields.push({ collection, id, path, before: a, after: b });
  };
  walk(before, after, []);
  return fields;
}

function describeWrites(fields: FieldChange[], before: GraphState, after: GraphState, canvasId?: string): Writes {
  const refs = new Set<string>(), identities = new Set<string>(), topology = new Set<string>(), placements = new Set<string>();
  const edges = new Set<string>();
  for (const field of fields) {
    const { collection, id, path } = field;
    const ref = directoryField(field) ? path[1] : id;
    const inCanvas = collection !== 'canvases' || id === canvasId;
    if (placementField(path)) {
      refs.add(path[1]);
      if (inCanvas) placements.add(path[1]);
      continue;
    }
    refs.add(ref);
    if (!path.length || directoryField(field) && path.length === 2) {
      identities.add(ref);
      if (inCanvas) topology.add(ref);
    }
    if (memberLists.has(path.at(-1) ?? '')) {
      const members = field.members ?? [
        ...((field.before ?? []) as string[]), ...((field.after ?? []) as string[]),
      ];
      for (const member of members) {
        refs.add(member);
        if (inCanvas && path[0] !== 'design') topology.add(member);
      }
    }
    if (collection === 'edges') {
      edges.add(id);
      if (!path.length || edgeTopology.has(path[0])) topology.add(id);
    }
    if (collection === 'nodes' && path[0] === 'design' && (path.length === 1 || path[1] === 'type')) topology.add(ref);
    if (collection === 'nodes' && path[0] === 'design' && path.length === 1) {
      for (const value of [field.before, field.after]) if (isObject(value)) {
        for (const list of [value.memberIds, value.subjectIds]) if (Array.isArray(list)) list.forEach(ref => refs.add(ref));
      }
    }
  }
  const scope = new Set(refs);
  for (const graph of [before, after]) {
    for (const edge of graph.edges) if (edges.has(edge.edgeId) && !edge.removed) {
      refs.add(edge.sourceNodeId);
      refs.add(edge.targetNodeId);
    }
    const canvas = graph.canvases.find(item => item.canvasId === canvasId);
    if (!canvas) continue;
    const { parents } = getCanvasMembership(graph, canvas);
    for (const ref of refs) {
      let parent = parents.get(ref);
      while (parent && !scope.has(parent)) {
        scope.add(parent);
        parent = parents.get(parent);
      }
    }
  }
  for (const ref of refs) scope.add(ref);
  return { fields, refs, scope, identities, topology, placements };
}

function diffWrites(before: GraphState, after: GraphState, canvasId?: string, patches = graphDiff(before, after)): Writes {
  return describeWrites(patches.flatMap(patch => diffFields(patch.collection, patch.id, patch.before ?? undefined, patch.after ?? undefined)),
    before, after, canvasId);
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const ref of a) if (b.has(ref)) return true;
  return false;
}
function conflicts(a: Writes, b: Writes): boolean {
  return intersects(a.identities, b.scope) || intersects(b.identities, a.scope)
    || intersects(a.topology, b.scope) || intersects(b.topology, a.scope)
    || intersects(a.placements, b.placements)
    || a.fields.some(left => b.fields.some(right => left.collection === right.collection && left.id === right.id
      && left.path.slice(0, right.path.length).every((part, index) => part === right.path[index])
      && (!left.members || !right.members || left.members.some(member => right.members!.includes(member)))));
}

function mergeDrag(previous: Entry, next: Entry, before: GraphState, after: GraphState, canvasId: string): Entry | undefined {
  if (!previous.drag || !next.drag || previous.drag.id !== next.drag.id || previous.drag.parentId !== next.drag.parentId
    || next.drag.at < previous.drag.at || next.drag.at - previous.drag.at > DRAG_INTERVAL_MS
    || ![...previous.fields, ...next.fields].every(field => placementField(field.path))) return;
  const key = ({ collection, id, path }: FieldChange) => JSON.stringify([collection, id, path]);
  const fields = new Map(previous.fields.map(field => [key(field), field]));
  for (const field of next.fields) {
    const address = key(field), old = fields.get(address);
    fields.set(address, old ? { ...field, before: old.before } : field);
  }
  const changes = [...fields.values()].filter(field => !sameFieldValue(field.before, field.after));
  return { ...describeWrites(changes, before, after, canvasId), drag: next.drag };
}

function collections(graph: GraphState): Record<Collection, Record<string, unknown>> {
  return { nodes: graph.nodes, documents: graph.documents,
    canvases: Object.fromEntries(graph.canvases.map(canvas => [canvas.canvasId, canvas])),
    edges: Object.fromEntries(graph.edges.map(edge => [edge.edgeId, edge])) };
}

function candidateGraph(current: GraphState, fields: FieldChange[], direction: Direction): GraphState | undefined {
  const candidate = structuredClone(current), records = collections(candidate);
  const from = direction === 'undo' ? 'after' : 'before', to = direction === 'undo' ? 'before' : 'after';
  const valueAt = (value: unknown, path: string[]) => {
    for (const key of path) value = fieldValue(value, key);
    return value;
  };
  const matches = (field: FieldChange) => {
    const { collection, id, path } = field, record = valueAt(records[collection], [id]);
    if ((path.length && !record) || (directoryField(field) && path.length > 2 && !valueAt(record, path.slice(0, 2)))) return false;
    const live = valueAt(record, path), expected = field[from];
    if (field.members) {
      if (live !== undefined && !Array.isArray(live)) return false;
      return field.members.every(ref => Boolean((live as string[] | undefined)?.includes(ref)) === Boolean((expected as string[] | undefined)?.includes(ref)));
    }
    if (!path.length && live !== undefined && expected !== undefined)
      return diffFields(collection, id, live, expected).length === 0;
    return sameFieldValue(live, expected);
  };
  if (!fields.every(matches)) return;
  const updatedAt = now();
  for (const field of fields) {
    const { collection, id, path } = field, address = [id, ...path];
    let parent = records[collection];
    for (const part of address.slice(0, -1)) {
      if (!isObject(valueAt(parent, [part]))) Object.defineProperty(parent, part, { value: {}, writable: true, configurable: true, enumerable: true });
      parent = parent[part] as Record<string, unknown>;
    }
    const key = address.at(-1)!;
    let value = field[to];
    if (field.members) {
      const affected = new Set(field.members), order = (value ?? []) as string[];
      const list = ((valueAt(parent, [key]) ?? []) as string[]).filter(ref => !affected.has(ref));
      for (let i = 0; i < order.length; i++) if (affected.has(order[i])) {
        const following = order.slice(i + 1).find(ref => list.includes(ref));
        const leading = following === undefined ? order.slice(0, i).reverse().find(ref => list.includes(ref)) : undefined;
        const at = following !== undefined ? list.indexOf(following) : leading !== undefined ? list.indexOf(leading) + 1 : list.length;
        list.splice(at, 0, order[i]);
      }
      value = list.length || value !== undefined ? list : undefined;
    }
    if (value === undefined) delete parent[key];
    else Object.defineProperty(parent, key, { value: structuredClone(value), writable: true, configurable: true, enumerable: true });
  }
  const restoreOrder = <RecordType>(table: Record<string, unknown>, previousIds: string[]): RecordType[] =>
    [...new Set([...previousIds, ...Object.keys(table)])].filter(id => Object.hasOwn(table, id)).map(id => table[id] as RecordType);
  candidate.canvases = restoreOrder(records.canvases, current.canvases.map(canvas => canvas.canvasId));
  candidate.edges = restoreOrder<GraphEdge>(records.edges, current.edges.map(edge => edge.edgeId));
  for (const ref of new Set(fields.filter(field => field.collection === 'documents').map(field => field.id))) {
    const doc = candidate.documents[ref];
    if (!doc) continue;
    const previous = current.documents[ref];
    const lastUpdate = Date.parse(previous?.metadata.updatedAt ?? doc.metadata.updatedAt);
    doc.rev = Math.max(doc.rev, previous?.rev ?? 0) + 1;
    doc.metadata.updatedAt = lastUpdate >= Date.parse(updatedAt) ? new Date(lastUpdate + 1).toISOString() : updatedAt;
  }
  const affectedCanvases = new Set(fields.filter(field => field.collection === 'canvases').map(field => field.id));
  try {
    validateStructure(candidate);
    const endpoints = new Set([...Object.keys(candidate.nodes), ...Object.keys(candidate.documents),
      ...candidate.canvases.flatMap(canvas => [canvas.canvasId, ...Object.keys(canvas.directories)])]);
    if (candidate.edges.some(edge => !edge.removed && (!endpoints.has(edge.sourceNodeId) || !endpoints.has(edge.targetNodeId)))) return;
    validateRegionLayout(candidate);
    for (const canvas of candidate.canvases) {
      if (affectedCanvases.has(canvas.canvasId)) canvas.updatedAt = updatedAt;
      if (!Object.keys(canvas.collapsed).length) continue;
      const { members } = getCanvasMembership(candidate, canvas);
      const previous = current.canvases.find(record => record.canvasId === canvas.canvasId);
      const oldMembers = previous && getCanvasMembership(current, previous).members;
      for (const ref of Object.keys(canvas.collapsed)) if (!members.has(ref) && oldMembers?.has(ref)) delete canvas.collapsed[ref];
    }
    return prunePresentationPlacements(candidate);
  } catch {
    return;
  }
}

/** Process-local history for the one active canvas. Entries only change after COMMIT. */
export class UserUndoStack {
  private canvasId?: string;
  private epoch = 0;
  private readonly undo: Entry[] = [];
  private readonly redo: Entry[] = [];
  private lastDrag?: Entry;
  private readonly noOpReceipts = new Set<string>();

  constructor(private readonly repo: Repository) {}
  get activeEpoch() { return this.epoch; }

  seal(canvasId = this.canvasId, _reason?: string) {
    this.canvasId = canvasId;
    this.undo.length = this.redo.length = 0;
    this.lastDrag = undefined;
    return { ok: true as const, epoch: ++this.epoch };
  }
  dispose() {
    this.seal(undefined, 'shutdown');
    this.noOpReceipts.clear();
  }

  userCommit(tx: RepositoryTransaction, canvasId: string, capturedEpoch: number, command: string,
    before: GraphState, after: GraphState, drag?: Drag, patches?: GraphPatch[]) {
    if (barriers.has(command)) {
      tx.afterCommit(() => this.seal(capturedEpoch === this.epoch ? canvasId : undefined, command));
      return;
    }
    if (before === after) return;
    tx.afterCommit(() => {
      if (capturedEpoch !== this.epoch) {
        this.externalWrite(before, after, command === 'toggleCollapse', patches, !undoableCommands.has(command));
        return;
      }
      if (!undoableCommands.has(command)) {
        if (command === 'deleteCanvas' && canvasId === this.canvasId) {
          this.seal(undefined, command);
          return;
        }
        this.externalWrite(before, after, command === 'toggleCollapse', patches, true);
        return;
      }
      if (this.canvasId !== undefined && this.canvasId !== canvasId) {
        // The first undoable write from another canvas establishes the epoch for subsequent writes.
        this.seal(canvasId, 'canvas-switch');
        return;
      }
      this.canvasId = canvasId;
      const writes = diffWrites(before, after, canvasId, patches);
      if (!writes.fields.length) return;
      const entry: Entry = { ...writes, fields: structuredClone(writes.fields), drag };
      const previous = this.undo.at(-1);
      const merged = previous && previous === this.lastDrag ? mergeDrag(previous, entry, before, after, canvasId) : undefined;
      if (merged) this.undo.pop();
      const next = merged ?? entry;
      if (next.fields.length) this.undo.push(next);
      if (this.undo.length > HISTORY_LIMIT) this.undo.shift();
      this.lastDrag = next.drag && next.fields.length ? next : undefined;
      this.redo.length = 0;
    });
  }

  externalCommit(tx: RepositoryTransaction, before: GraphState | null, after: GraphState, patches?: GraphPatch[]) {
    if (before && before !== after) tx.afterCommit(() => this.externalWrite(before, after, false, patches));
  }

  private externalWrite(before: GraphState, after: GraphState, collapseOnly: boolean, patches?: GraphPatch[], preserveUnrelatedRedo = false) {
    if (!this.undo.length && !this.redo.length) return;
    const writes = diffWrites(before, after, this.canvasId, patches);
    if ((collapseOnly || preserveUnrelatedRedo) && !writes.fields.length) return;
    if (!preserveUnrelatedRedo || this.redo.some(entry => conflicts(entry, writes))) this.redo.length = 0;
    for (let index = this.undo.length - 1; index >= 0; index--) {
      if (!conflicts(this.undo[index], writes)) continue;
      this.undo.splice(0, index + 1);
      if (this.undo.at(-1) !== this.lastDrag) this.lastDrag = undefined;
      break;
    }
  }

  apply(direction: Direction, request: HistoryRequest, occupied: Set<string>): HistoryResult {
    const { canvasId, expectedEpoch } = request;
    const operationId = typeof request.operationId === 'string' ? request.operationId : undefined;
    const state = this.repo.state, epoch = this.epoch;
    const unchanged: HistoryResult = { ok: true, applied: false, graphRevision: state.graphRevision, epoch };
    const rememberNoOp = () => {
      if (operationId !== undefined) this.noOpReceipts.add(operationId);
      return unchanged;
    };
    if (canvasId !== this.canvasId || expectedEpoch !== undefined && expectedEpoch !== epoch) return rememberNoOp();
    if (operationId !== undefined) {
      const receipt = state.events.find(event => event.type === 'graph.user_history_applied' && event.payload.operationId === operationId);
      if (receipt) return receipt.payload.direction === direction && receipt.payload.canvasId === canvasId && receipt.payload.epoch === epoch
        ? { ...unchanged, applied: true } : unchanged;
      if (this.noOpReceipts.has(operationId)) return unchanged;
    }
    const source = direction === 'undo' ? this.undo : this.redo, destination = direction === 'undo' ? this.redo : this.undo;
    const entry = source.at(-1), before = state.graph;
    if (!entry || !before?.canvases.some(canvas => canvas.canvasId === canvasId)) return rememberNoOp();
    const protectedIds = activePlacementProtection(before, canvasId, occupied);
    if (intersects(entry.refs, occupied) || intersects(entry.placements, protectedIds)
      || intersects(entry.topology, protectedIds)) return rememberNoOp();

    const next = candidateGraph(before, entry.fields, direction);
    try {
      return this.repo.transaction((state, tx) => {
        if (!next) {
          tx.afterCommit(() => {
            if (this.epoch !== epoch || source.at(-1) !== entry) return;
            source.length = 0;
            this.lastDrag = undefined;
            rememberNoOp();
          });
          return unchanged;
        }
        state.graph = next;
        state.graphRevision++;
        protectReviewWrites(state, before, next, tx);
        reconcileSessionRoots(this.repo);
        this.repo.event('system', 'graph.user_history_applied', { canvasId, direction, epoch,
          operationId: operationId ?? id('user-history:'), graphRevision: state.graphRevision });
        tx.afterCommit(() => {
          if (this.epoch !== epoch || source.at(-1) !== entry) return;
          source.pop();
          destination.push(entry);
          this.lastDrag = undefined;
        });
        return { ok: true, applied: true, graphRevision: state.graphRevision, epoch };
      });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code?.startsWith('ERR_SQLITE')) return unchanged;
      throw cause;
    }
  }
}
