import { canvasDirectory, canvasDirectories } from './canvas';
import { RECORD_HEADER_HEIGHT, RECORD_PADDING, type CanvasRecord, type Point } from './types';
import { fallbackPlacementAt } from './layout';
import { presentationPlacement } from './presentationLayout';
import type { GraphState } from './types';
import { getCanvasMembership, getHierarchyIndex } from './hierarchyIndex';

/** Canvas references never participate in this parent index. */
export function documentParents(state: GraphState): Map<string, string> {
  return getHierarchyIndex(state).documentParents;
}

export interface DocumentTree { rootId: string; name: string }
export function getDocumentTree(state: GraphState, id: string): DocumentTree {
  if (!state.documents[id]) throw new Error('图文档目录不存在');
  const rootId = getHierarchyIndex(state).treeRoots.get(id) ?? id;
  return { rootId, name: `${state.documents[rootId].name}目录树` };
}


export function subtreeIds(state: GraphState, canvas: CanvasRecord, rootId: string): Set<string> {
  const ids = new Set<string>(), pending = [rootId];
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    const record = state.documents[id];
    for (const child of canvasDirectory(canvas, id)?.childIds ?? (record ? [...record.childDocumentIds, ...record.childNodeIds] : [])) pending.push(child);
  }
  return ids;
}

function appearsOnCanvases(state: GraphState, ids: Set<string>, count: number, except?: string): boolean {
  for (const canvas of state.canvases) {
    if (canvas.canvasId === except) continue;
    const members = getCanvasMembership(state, canvas).members;
    for (const id of ids) if (members.has(id)) {
      if (--count === 0) return true;
      break;
    }
  }
  return false;
}

export function isSubtreeSharedOutsideCanvas(state: GraphState, canvasId: string, rootId: string): boolean {
  const source = state.canvases.find(canvas => canvas.canvasId === canvasId)!;
  return appearsOnCanvases(state, subtreeIds(state, source, rootId), 1, canvasId);
}

function legacyRootIsShared(graph: GraphState, id: string): boolean {
  return graph.canvases.length > 1 && appearsOnCanvases(graph, subtreeIds(graph, graph.canvases[0], id), 2);
}

type LegacyCanvas = CanvasRecord & { excludedDocumentIds?: string[] };

/** Capture the old visible paths before detaching any ancestor or clearing exclusions. */
function legacyAnchors(graph: GraphState, canvas: LegacyCanvas): Map<string, Point> {
  const result = new Map<string, Point>(), hidden = new Set(canvas.excludedDocumentIds);
  function visit(parent: string, origin: Point) {
    const doc = graph.documents[parent], dir = canvasDirectory(canvas, parent);
    const children = dir?.childIds ?? (doc ? [...doc.childDocumentIds, ...doc.childNodeIds] : []);
    for (const [i, id] of [...children].sort().entries()) {
      if (hidden.has(id)) continue;
      if (result.has(id)) throw new Error('旧画布包含重复或循环的目录');
      const p = presentationPlacement(canvas, id, parent, (doc?.placements ?? canvas.placements)[id] ?? fallbackPlacementAt(i));
      const anchor = { x: origin.x + p.x, y: origin.y + p.y };
      result.set(id, anchor);
      if (!graph.nodes[id]) visit(id, { x: anchor.x + RECORD_PADDING, y: anchor.y + RECORD_PADDING + RECORD_HEADER_HEIGHT });
    }
  }
  visit(canvas.canvasId, { x: 0, y: 0 });
  return result;
}

export function needsDocumentMigration(graph: GraphState): boolean {
  const parents = documentParents(graph);
  if (graph.canvases.some((canvas: LegacyCanvas) => canvas.excludedDocumentIds?.length)) return true;
  return Object.values(graph.documents).some(doc => {
    const id = doc.documentId;
    if (doc.kind === 'document') return parents.has(id);
    if (parents.has(id)) return false;
    return legacyRootIsShared(graph, id);
  });
}

export function flattenNestedDocuments(graph: GraphState): GraphState {
  if (!needsDocumentMigration(graph)) return graph;
  const next = structuredClone(graph);
  const { documentParents: parents, mounts } = getHierarchyIndex(graph);
  const views = new Map(graph.canvases.map(c => [c.canvasId, legacyAnchors(graph, c)]));
  const hidden = new Set(graph.canvases.flatMap((c: LegacyCanvas) => c.excludedDocumentIds ?? []));
  const depths = new Map<string, number>();
  const depth = (id: string): number => {
    if (!depths.has(id)) depths.set(id, parents.has(id) ? 1 + depth(parents.get(id)!) : 0);
    return depths.get(id)!;
  };
  const records = Object.values(next.documents).sort((a, b) => depth(b.documentId) - depth(a.documentId));
  for (const doc of records) {
    const id = doc.documentId, parent = parents.get(id);
    if (doc.kind !== 'document' || !parent) continue;
    if (!mounts.has(id) && !hidden.has(id)) { doc.kind = 'subgraph'; continue; }
    const owner = next.documents[parent];
    owner.childDocumentIds = owner.childDocumentIds.filter(child => child !== id);
    delete owner.placements[id]; owner.rev++;
    for (const canvas of next.canvases) {
      const pos = views.get(canvas.canvasId)!.get(id);
      if (pos && !canvasDirectories(canvas).some(dir => dir.childIds.includes(id))) {
        canvas.childIds.push(id); canvas.placements[id] = { ...pos, source: 'auto' };
      }
    }
  }
  for (const doc of records) {
    if (doc.kind !== 'subgraph' || parents.has(doc.documentId)) continue;
    if (legacyRootIsShared(next, doc.documentId)) doc.kind = 'document';
  }
  for (const canvas of next.canvases as LegacyCanvas[]) {
    const excluded = new Set(canvas.excludedDocumentIds);
    for (const dir of canvasDirectories(canvas)) dir.childIds = dir.childIds.filter(id => !excluded.has(id));
    delete canvas.excludedDocumentIds;
  }
  return next;
}
