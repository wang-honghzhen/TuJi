import { createHash } from 'node:crypto';
import { getCanvasPaths } from '@/v3/paths';
import { isDraftPreviewOnly } from '@/v3/canvasProjection';
import { getCanvasMembership, getHierarchyIndex, isEdgeVisibleOnCanvas, owningDocumentId } from '@/v3/hierarchyIndex';
import type { CanvasRecord, DesignNodeData, GraphEdge, GraphState } from '@/v3/types';
import type {
  AppSnapshot,
  CanvasSeenEntry,
  GraphChangeItem,
  GraphChangeLogEntry,
  Task,
  Workspace,
} from '../domain';
import { transactionFor } from './repositoryTransaction';

export type CanvasSeen = Record<string, CanvasSeenEntry>;
export interface CanvasObject {
  id: string;
  kind: CanvasSeenEntry['kind'];
  name: string;
  content: string;
  parentId?: string;
  path: string[];
  children: string[];
  edges: string[];
  hash: string;
  /** Mount-only changes fence writes but aren't edits to the original item. */
  contentHash?: string;
  edgeHash?: string;
  design?: DesignNodeData;
  figure?: import('@/shared/figures').NodeFigure;
  edge?: GraphEdge;
  sharing?: { sharedCanvasCount: number; sharedDocumentRef?: string };
}
export const semanticHash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const edgeFields = (e: GraphEdge) => [
  e.sourceNodeId,
  e.targetNodeId,
  e.directed,
  e.relationKind ?? null,
  e.membershipFor ?? null,
  e.edgeContent,
  e.routeStyle ?? null,
];
const cache = new WeakMap<GraphState, Map<string, Map<string, CanvasObject>>>();
const mountCache = new WeakMap<GraphState, Map<string, {ids: string[]; sharedHash?: string}>>();

/** A temporary preview of the same document isn't a separate destination.
 * Editing from the preview itself still needs to disclose all other mounts. */
export function countsForSharing(graph: GraphState, canvas: CanvasRecord, currentId: string) {
  return canvas.canvasId === currentId || !isDraftPreviewOnly(graph,canvas);
}

/** Keep canvas identities private. A change of mounts, even at the same count,
 * invalidates the old observation before an edit may propagate to new places. */
function documentMounts(graph: GraphState, current: CanvasRecord) {
  const preview = isDraftPreviewOnly(graph,current);
  const cached = mountCache.get(graph);
  if (!preview && cached) return cached;
  const active = new Set(graph.canvases.filter(c=>countsForSharing(graph,c,current.canvasId)).map(c=>c.canvasId));
  const result = new Map<string, {ids: string[]; sharedHash?: string}>();
  for (const [id, rows] of getHierarchyIndex(graph).mounts) {
    const ids = [...new Set(rows.map(row => row.canvasId).filter(id=>active.has(id)))].sort();
    result.set(id, {ids,sharedHash:ids.length > 1 ? semanticHash([id, ids]) : undefined});
  }
  if (!preview) mountCache.set(graph, result);
  return result;
}

export function canvasObjects(graph: GraphState, canvasId: string): Map<string, CanvasObject> {
  let canvases = cache.get(graph);
  if (!canvases) cache.set(graph, (canvases = new Map()));
  const cached = canvases.get(canvasId);
  if (cached) return cached;
  const objects = new Map<string, CanvasObject>();
  const canvas = graph.canvases.find((c) => c.canvasId === canvasId);
  if (!canvas) return objects;
  const membership = getCanvasMembership(graph, canvas);
  const mounts = documentMounts(graph,canvas);
  for (const row of getCanvasPaths(graph, canvas)) {
    if (row.kind === 'root') continue;
    const node = graph.nodes[row.id],
      doc = graph.documents[row.id],
      dir = canvas.directories[row.id];
    const name = row.segments.at(-1)!.name,
      content = node?.content ?? doc?.metadata.description ?? dir?.description ?? '';
    const children = dir?.childIds ?? (doc ? [...doc.childDocumentIds, ...doc.childNodeIds] : []);
    const design = node?.design;
    const data = design ? Object.entries(design).sort(([a], [b]) => a.localeCompare(b)) : null;
    const root = owningDocumentId(graph, row.id);
    const mount = root && mounts.get(root);
    const shared = mount && mount.sharedHash;
    const bodyHash = semanticHash(
      node ? [name, content, data, row.parentId, ...(node.figure ? [node.figure.key] : [])] : [row.kind, name, content, row.parentId, [...children].sort()]
    );
    objects.set(row.id, {
      id: row.id,
      kind: row.kind,
      name,
      content,
      parentId: row.parentId,
      children,
      design,
      ...(node?.figure ? { figure: node.figure } : {}),
      path: row.segments.slice(1).map((s) => s.name),
      edges: [],
      hash: shared ? semanticHash([bodyHash, shared]) : bodyHash,
      ...(shared && root && mount ? { contentHash: bodyHash, sharing: { sharedDocumentRef: root, sharedCanvasCount: mount.ids.length } } : {}),
    });
  }
  for (const edge of graph.edges) {
    if (!isEdgeVisibleOnCanvas(graph, membership, edge)) continue;
    const a = objects.get(edge.sourceNodeId),
      b = objects.get(edge.targetNodeId);
    a?.edges.push(edge.edgeId);
    if (b !== a) b?.edges.push(edge.edgeId);
    // A private endpoint restricts the edge to its own canvas. Two document
    // endpoints make it visible on either set of mounts, including outside edges.
    const left = owningDocumentId(graph, edge.sourceNodeId), right = owningDocumentId(graph, edge.targetNodeId);
    const visibleOn = left && right ? left === right ? mounts.get(left)?.ids ?? []
      : [...new Set([...(mounts.get(left)?.ids ?? []), ...(mounts.get(right)?.ids ?? [])])].sort() : [];
    objects.set(edge.edgeId, {
      id: edge.edgeId,
      kind: 'edge',
      name: edge.edgeContent,
      content: edge.edgeContent,
      hash: semanticHash(visibleOn.length > 1 ? [edgeFields(edge), visibleOn] : edgeFields(edge)),
      ...(visibleOn.length > 1 ? {contentHash:semanticHash(edgeFields(edge)), sharing: {sharedCanvasCount:visibleOn.length,
        ...(left === right && left && objects.has(left) ? {sharedDocumentRef:left} : {})}} : {}),
      edge,
      path: [],
      children: [],
      edges: [],
    });
  }
  for (const item of objects.values())
    if (item.kind === 'node')
      item.edgeHash = semanticHash(item.edges.sort().map((id) => [id, ...edgeFields(objects.get(id)!.edge!)]));
  canvases.set(canvasId, objects);
  return objects;
}

function mergeRanges(ranges: Array<[number, number]>, addition: [number, number]): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...ranges, addition].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
export function canvasCard(item: CanvasObject) {
  const name = item.name.slice(0, 240);
  return {
    refId: item.id,
    kind: item.kind,
    ...item.sharing,
    name,
    ...(name.length < item.name.length ? { nameTruncated: true } : {}),
  };
}

export interface Delivery {
  figureRange?: { start: number; end: number; length: number };
  listSlice?: { field: 'children' | 'edges'; start: number; end: number; length: number };
  metaSlice?: { field: 'name' | 'design'; start: number; end: number; length: number };
  name?: boolean;
  design?: boolean;
  range?: [number, number];
  members?: boolean;
  edges?: boolean;
  full?: boolean;
}
export function observe(seen: CanvasSeen, item: CanvasObject, seq: number, delivery: Delivery = {}, taskId?: string) {
  const old = Object.hasOwn(seen, item.id) ? seen[item.id] : undefined;
  const row: CanvasSeenEntry =
    old?.hash === item.hash
      ? { ...old, lastSeq: seq }
      : { kind: item.kind, hash: item.hash, lastSeq: seq, fullBody: false };
  if (delivery.figureRange && item.figure) {
    // Once a turn has ended only the caption is in the default prompt.
    if (row.figureTaskId !== taskId) {
      row.figureTaskId = taskId;
      delete row.figurePrefix;
      delete row.figureRead;
    }
    const {start,end,length} = delivery.figureRange;
    if (start <= (row.figurePrefix ?? 0)) {
      row.figurePrefix = Math.max(row.figurePrefix ?? 0, end);
      if (row.figurePrefix === length) { row.figureRead = item.figure.key; delete row.figurePrefix; }
    }
  }
  if (delivery.name) row.hasName = true;
  if (delivery.design) row.hasDesign = true;
  if (delivery.metaSlice) {
    const { field, start, end, length } = delivery.metaSlice;
    const prefix = row.metaPrefix?.[field] ?? 0;
    if (start <= prefix && end > prefix) {
      if (end === length) {
        if (field === 'name') row.hasName = true;
        else row.hasDesign = true;
      } else row.metaPrefix = { ...row.metaPrefix, [field]: end };
    }
  }
  if (row.metaPrefix) {
    row.metaPrefix = { ...row.metaPrefix };
    if (row.hasName) delete row.metaPrefix.name;
    if (row.hasDesign) delete row.metaPrefix.design;
    if (!Object.keys(row.metaPrefix).length) delete row.metaPrefix;
  }
  row.hasMeta = row.hasName === true && (!item.design || row.hasDesign === true);
  if (delivery.range && !row.fullBody) row.bodyRanges = mergeRanges(row.bodyRanges ?? [], delivery.range);
  if (
    delivery.full ||
    (row.hasMeta &&
      row.bodyRanges?.length === 1 &&
      row.bodyRanges[0][0] === 0 &&
      row.bodyRanges[0][1] === item.content.length)
  ) {
    row.fullBody = true;
    delete row.bodyRanges;
  }
  if (delivery.listSlice) {
    const { field, start, end, length } = delivery.listSlice;
    if (field === 'children') {
      const prefix = row.memberPrefix ?? 0;
      if (start <= prefix && !row.hasMembers) {
        if (end === length) row.hasMembers = true;
        else if (end > prefix) row.memberPrefix = end;
      }
    } else if (item.edgeHash && item.edgeHash !== row.edgeHash) {
      const prefix = row.edgePage?.hash === item.edgeHash ? row.edgePage.end : 0;
      if (start <= prefix) {
        if (end === length) row.edgeHash = item.edgeHash;
        else if (end > prefix) row.edgePage = { hash: item.edgeHash, end };
      }
    }
  }
  if (delivery.members) row.hasMembers = true;
  if (delivery.edges) row.edgeHash = item.edgeHash;
  if (row.hasMembers) delete row.memberPrefix;
  if (row.edgeHash === item.edgeHash) delete row.edgePage;
  Object.defineProperty(seen, item.id, { value: row, enumerable: true, writable: true, configurable: true });
}
export function staleSeen(entry: CanvasSeenEntry, live?: CanvasObject) {
  return entry.hash !== live?.hash || (entry.edgeHash !== undefined && entry.edgeHash !== live?.edgeHash);
}
export function trimSeen(seen: CanvasSeen, objects: Map<string, CanvasObject>) {
  const entries = Object.entries(seen);
  if (entries.length <= 2000) return;
  const priority = ([id, entry]: [string, CanvasSeenEntry]) =>
    staleSeen(entry, objects.get(id)) ? 2 : Number(entry.fullBody);
  entries.sort((a, b) => priority(a) - priority(b) || a[1].lastSeq - b[1].lastSeq);
  for (const [id] of entries.slice(0, entries.length - 2000)) delete seen[id];
}

export function recordCanvasChanges(
  state: AppSnapshot,
  before: GraphState | null,
  actor: GraphChangeLogEntry['actor'],
  task?: Task,
) {
  if (!before || !state.graph) return;
  const after = state.graph,
    items = new Map<string, GraphChangeItem>();
  for (const canvasId of new Set([...before.canvases, ...after.canvases].map((c) => c.canvasId))) {
    const old = canvasObjects(before, canvasId),
      current = canvasObjects(after, canvasId);
    for (const id of new Set([...old.keys(), ...current.keys()])) {
      const a = old.get(id),
        b = current.get(id);
      if ((a?.contentHash ?? a?.hash) === (b?.contentHash ?? b?.hash)) continue;
      const obj = (b ?? a)!;
      const op = !a ? 'create' : !b ? 'delete' : a.parentId !== b.parentId ? 'move' : 'update';
      const key = JSON.stringify([id, op, obj.parentId]),
        prior = items.get(key);
      if (prior) {
        prior.canvasIds.push(canvasId);
        continue;
      }
      items.set(key, {
        id,
        kind: obj.kind,
        op,
        name: obj.name.slice(0, 120),
        parentId: obj.parentId,
        ...(obj.edge ? { endpoints: [obj.edge.sourceNodeId, obj.edge.targetNodeId] as [string, string] } : {}),
        canvasIds: [canvasId],
      });
    }
  }
  if (!items.size) return;
  const tx = transactionFor(state);
  tx?.touchMeta('canvasChangelog');
  const log = (state.canvasChangelog ??= []);
  log.push({
    graphRevision: state.graphRevision,
    at: new Date().toISOString(),
    actor,
    taskId: task?.id,
    sessionId: task?.sessionId,
    items: [...items.values()],
  });
  if (log.length > 500) {
    tx?.touchMeta('oldestChangelogRev');
    state.oldestChangelogRev = log.splice(0, log.length - 500).at(-1)!.graphRevision;
  }
}

export function canvasNotice(
  state: AppSnapshot,
  task: Task,
  workspace: Workspace,
  encode: (id: string) => string,
  compressed = false
): string {
  if (!state.graph) return '';
  const since = workspace.lastSeenGraphRev ?? state.graphRevision;
  const log = state.canvasChangelog ?? [],
    overflow = since < (state.oldestChangelogRev ?? 0);
  if (!compressed && !overflow && (since === state.graphRevision || (log.at(-1)?.graphRevision ?? 0) <= since))
    return '';
  const live = canvasObjects(state.graph, task.canvasId),
    seen = workspace.canvasSeen ?? {};
  const changes = new Map<
    string,
    { op: GraphChangeItem['op']; name: string; revert: boolean; parentId?: string; endpoints?: [string, string] }
  >();
  for (const entry of log) {
    if (entry.graphRevision <= since || (entry.actor === 'ai' && entry.sessionId === task.sessionId)) continue;
    for (const item of entry.items) {
      if (!item.canvasIds.includes(task.canvasId)) continue;
      const previous = changes.get(item.id);
      if (
        previous?.op === 'create' &&
        item.op === 'delete' &&
        entry.actor !== 'review_revert' &&
        !previous.revert
      ) {
        changes.delete(item.id);
        continue;
      }
      changes.set(item.id, { ...item, revert: entry.actor === 'review_revert' || previous?.revert === true });
    }
  }
  const staleIds =
    compressed || overflow ? Object.keys(seen).filter((id) => staleSeen(seen[id], live.get(id))) : [];
  if (overflow && !compressed)
    for (const id of staleIds) {
      if (!changes.has(id))
        changes.set(id, { op: live.has(id) ? 'update' : 'delete', name: live.get(id)?.name ?? '', revert: false });
    }
  const compactLine =
    compressed && staleIds.length
      ? '[画布状态提醒] 此前读过且已变化：' +
        staleIds.slice(0, 20).map(encode).join('、') +
        (staleIds.length > 20 ? '，另有 ' + (staleIds.length - 20) + ' 项' : '') +
        '。'
      : '';
  const rows = [...changes]
    .filter(([id, item]) => item.revert || !seen[id] || staleSeen(seen[id], live.get(id)))
    .sort(([a], [b]) => Number(!!seen[b]) - Number(!!seen[a]));
  if (!rows.length) return compactLine;
  const shown = rows.slice(0, rows.length > 20 && !overflow ? 15 : 20);
  const lines = shown.map(([id, item]) => {
    const present = live.has(id);
    const label = item.revert
      ? '用户回退'
      : !present
        ? '删除/移出'
        : { create: '新增', update: '更新', move: '移动', delete: '删除/移出' }[item.op];
    const name = present ? item.name : '';
    const parent = present && item.parentId && live.has(item.parentId) ? ' → ' + encode(item.parentId) : '';
    const endpoints =
      present && item.endpoints && live.has(item.endpoints[0]) && live.has(item.endpoints[1])
        ? '（' + item.endpoints.map(encode).join(' → ') + '）'
        : '';
    return (
      '- ' +
      label +
      '：' +
      encode(id) +
      (name ? '（' + name.slice(0, 80) + '）' : '') +
      parent +
      endpoints +
      (seen[id] ? ' ※此前读过' : '') +
      (item.revert ? '（未经新要求勿补回）' : '')
    );
  });
  if (rows.length > shown.length) lines.push('另有 ' + (rows.length - shown.length) + ' 项变更。');
  return (
    '[画布状态提醒] 自上次请求以来有以下外部变更：\n' +
    lines.join('\n') +
    '\n涉及已过时对象作答或修改前，请先重新读取。' +
    (compactLine ? '\n' + compactLine : '')
  );
}
