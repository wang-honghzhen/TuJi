import { canvasDirectories, canvasDirectory, canvasDirectoryEntries } from './canvas';
import { graphIdAllocator } from './ids';
import { buildRenderModel, findFreeDocumentPlacement } from './layout';
import { commitStructure, deleteEdge, prepareDocumentAddition, pruneInvalidEdges, removeDocument } from './storage';
import { documentParents, isSubtreeSharedOutsideCanvas, subtreeIds } from './documentTrees';
import { copyAsSubgraph } from './snapshots';
import type { CanvasRecord, GraphRecord, GraphState, Placement, Point } from './types';
import { RECORD_HEADER_HEIGHT, RECORD_PADDING } from './types';
import { getCanvasPaths, type GraphPath } from './paths';
import { documentProjection, reconcileCanvasReferences } from './canvasProjection';
import { getCanvasMembership, isDocumentOwnedEntity, owningDocumentId } from './hierarchyIndex';
import { designData, modeOf, remapDesign } from './design';
import type { DesignNodeData } from './types';

export type StructureCommand =
  | { type: 'createNode'; parentId: string; name: string; content: string; design?: DesignNodeData; point?: Point }
  | { type: 'createSubgraph'; parentId: string; name: string; content: string; ids?: string[]; point?: Point }
  | { type: 'move' | 'moveCanvasItems' | 'reparentContent'; ids: string[]; parentId: string }
  | { type: 'deleteNode'; id: string }
  | { type: 'deleteEdge'; id: string }
  | { type: 'deleteSubgraph'; id: string; mode: 'cascade' | 'promote' }
  | { type: 'deleteDocument'; id: string; mode: 'detach' }
  | { type: 'destroyDocument'; id: string; mode: 'keepSubgraphs' | 'purge' }
  | { type: 'replaceDocument'; id: string }
  | { type: 'registerDocument'; id: string }
  | { type: 'importDocument'; id: string; mode: 'reference' | 'snapshot'; point?: Point }
  | { type: 'convertDocumentToLocalSubgraph'; id: string }
  | { type: 'duplicate'; id: string; parentId: string; name?: string }
  | { type: 'cleanupEdges' };
export interface StructureResult {
  state: GraphState;
  id?: string;
  cleanedEdges: number;
  identityMap?: Record<string, string>;
  identityMapsByCanvas?: Record<string, Record<string, string>>;
  affectedFormalCanvasIds?: string[];
  detachedCopy?: boolean;
  cleared?: boolean;
}
export type PathOption = GraphPath;

export function getStructurePaths(state: GraphState, canvas: CanvasRecord): PathOption[] {
  return getCanvasPaths(state, canvas);
}

export function normalizeStructureSelection(state: GraphState, canvas: CanvasRecord, ids: string[]): string[] {
  const paths = getStructurePaths(state, canvas); const parents = new Map(paths.map((item) => [item.id, item.parentId]));
  const chosen = new Set(ids);
  return [...chosen].filter((id) => {
    const item = paths.find((row) => row.id === id);
    if (!item || item.kind === 'root') throw new Error('请选择节点、子图或图文档，画布根不能移动');
    let parent = parents.get(id); while (parent) { if (chosen.has(parent)) return false; parent = parents.get(parent); }
    return true;
  });
}

export function getMoveTargets(state: GraphState, canvas: CanvasRecord, ids: string[]): PathOption[] {
  const paths = getStructurePaths(state, canvas); const parents = new Map(paths.map((item) => [item.id, item.parentId]));
  const selected = new Set(ids);
  const originalParents = documentParents(state);
  const carriedRecords = new Set<string>();
  const hasDocument = (id: string): boolean => state.documents[id]?.kind === 'document' ||
    (canvasDirectory(canvas, id)?.childIds ?? state.documents[id]?.childDocumentIds ?? []).some(hasDocument);
  const carriesDocument = ids.some(hasDocument);
  const collect = (id: string) => {
    if (state.documents[id]) { carriedRecords.add(id); return; }
    canvasDirectory(canvas, id)?.childIds.forEach(collect);
  };
  ids.forEach(collect);
  return paths.filter((item) => {
    if (item.kind === 'node') return false;
    if (carriesDocument) {
      let ancestor: string | undefined = item.id;
      while (ancestor) { if (state.documents[ancestor]?.kind === 'document') return false; ancestor = originalParents.get(ancestor); }
    }
    let id: string | undefined = item.id;
    while (id) { if (selected.has(id)) return false; id = parents.get(id); }
    id = item.id;
    while (id) { if (carriedRecords.has(id)) return false; id = originalParents.get(id); }
    return true;
  });
}

export function ownershipNotice(state: GraphState, canvas: CanvasRecord, ids: string[], parentId: string): string | null {
  if (!canvasDirectory(canvas, parentId)) return null;
  let count = 0;
  const documentNodes = new Set(Object.values(state.documents).flatMap((record) => record.childNodeIds));
  const visit = (id: string) => {
    if (state.nodes[id]) { if (documentNodes.has(id)) count++; return; }
    const record = state.documents[id]; if (record?.kind === 'document') return;
    (canvasDirectory(canvas, id)?.childIds ?? (record ? [...record.childNodeIds, ...record.childDocumentIds] : [])).forEach(visit);
  };
  const parents = new Map(getStructurePaths(state, canvas).map(row => [row.id, row.parentId]));
  normalizeStructureSelection(state, canvas, ids).filter(id => !canvasDirectory(canvas, parents.get(id) ?? '')).forEach(visit);
  return count ? `${count} 个节点将从图文档归属转为当前画布局部节点。其他引用原图文档的画布将不再包含这些节点；节点和关系数据会保留。` : null;
}

export function applyStructureCommand(state: GraphState, canvasId: string, command: StructureCommand, protectedIds?: ReadonlySet<string>): StructureResult {
  if (command.type === 'destroyDocument') return destroyDocument(state, command.id, command.mode);
  const source = state.canvases.find((item) => item.canvasId === canvasId); if (!source) throw new Error('画布不存在');
  if (command.type === 'importDocument' && state.documents[command.id] && modeOf(source) !== modeOf(state.documents[command.id])) throw new Error('探索与设计图文档不能互相引入');
  if (command.type === 'deleteEdge') return { state: deleteEdge(state, command.id), cleanedEdges: 0 };
  if (command.type === 'importDocument' && command.mode === 'reference') {
    return { state: commitStructure(prepareDocumentAddition(state, canvasId, command.id, command.point), state), id: command.id, cleanedEdges: 0 };
  }
  if (command.type === 'deleteDocument') {
    if (state.documents[command.id]?.kind !== 'document') throw new Error('图文档不存在');
    return { state: removeDocument(state, canvasId, command.id), cleanedEdges: 0 };
  }
  if (command.type === 'replaceDocument') return replaceDocumentWithDirectory(state, source, command.id);
  if (command.type === 'convertDocumentToLocalSubgraph') {
    const { state: converted, id } = replaceDocumentWithDirectory(state, source, command.id);
    return { state: converted, id, detachedCopy: true, cleanedEdges: 0 };
  }
  const natural = buildRenderModel(state, source, { zoom: 1, ignoreCollapse: true, skipEdges: true });
  const world = new Map(natural.blocks.map((block) => [block.id, block.anchor]));
  const next: GraphState = JSON.parse(JSON.stringify(state));
  const canvas = next.canvases.find((item) => item.canvasId === canvasId)!;
  const now = new Date().toISOString();
  const pathRows = getStructurePaths(state, source);
  const parents = new Map(pathRows.map((item) => [item.id, item.parentId]));

  const getChildren = (id: string) => canvasDirectory(canvas, id)?.childIds ??
    (next.documents[id] ? [...next.documents[id].childDocumentIds, ...next.documents[id].childNodeIds] : []);
  const touch = (record: GraphRecord) => { record.rev++; record.metadata.updatedAt = now; };
  const containsDocument = (id: string) => [...subtreeIds(next, canvas, id)].some(child => next.documents[child]?.kind === 'document');
  const detachEverywhere = (id: string) => {
    for (const record of Object.values(next.documents)) {
      if (!record.childNodeIds.includes(id) && !record.childDocumentIds.includes(id)) continue;
      record.childNodeIds = record.childNodeIds.filter((child) => child !== id);
      record.childDocumentIds = record.childDocumentIds.filter((child) => child !== id); delete record.placements[id]; touch(record);
    }
    for (const item of next.canvases) for (const directory of canvasDirectories(item)) {
      if (!directory.childIds.includes(id)) continue;
      directory.childIds = directory.childIds.filter((child) => child !== id); delete item.placements[id]; item.updatedAt = now;
    }
    for (const item of next.canvases) if (item.nodeReferenceIds) item.nodeReferenceIds = item.nodeReferenceIds.filter((child) => child !== id);
  };
  const detachDocumentParent = (id: string) => {
    for (const record of Object.values(next.documents)) {
      if (!record.childDocumentIds.includes(id)) continue;
      record.childDocumentIds = record.childDocumentIds.filter((child) => child !== id); delete record.placements[id]; touch(record);
    }
  };
  const detachCanvasReference = (id: string) => {
    for (const directory of canvasDirectories(canvas)) directory.childIds = directory.childIds.filter((child) => child !== id);
    delete canvas.placements[id];
  };
  const origin = (id: string): Point => {
    if (id === canvas.canvasId) return { x: 0, y: 0 };
    const anchor = world.get(id); if (!anchor) throw new Error('目标目录不在当前画布');
    return { x: anchor.x + RECORD_PADDING, y: anchor.y + RECORD_HEADER_HEIGHT + RECORD_PADDING };
  };
  const checkParent = (id: string) => {
    if (!pathRows.some((item) => item.id === id && item.kind !== 'node')) throw new Error('请选择当前画布中的有效目录');
  };
  const attach = (id: string, parentId: string, anchor: Point) => {
    const base = origin(parentId); const placement: Placement = { x: anchor.x - base.x, y: anchor.y - base.y, source: 'auto' };
    const parent = next.documents[parentId];
    if (parent) {
      (next.nodes[id] ? parent.childNodeIds : parent.childDocumentIds).push(id); parent.placements[id] = placement; touch(parent);
    } else {
      canvasDirectory(canvas, parentId).childIds.push(id); canvas.placements[id] = placement;
    }
  };
  const convert = (id: string, toCanvas: boolean) => {
    if (next.nodes[id]) return;
    const record = next.documents[id]; const directory = canvasDirectory(canvas, id);
    if (toCanvas && record?.kind === 'subgraph') {
      const children = [...record.childDocumentIds, ...record.childNodeIds];
      canvas.directories[id] = { name: record.name, description: record.metadata.description, childIds: children };
      children.forEach((child) => { canvas.placements[child] = record.placements[child] ?? { x: 0, y: 0, source: 'auto' }; });
      delete next.documents[id];
      for (const item of next.canvases) if (item.canvasId !== canvasId) for (const dir of canvasDirectories(item)) {
        dir.childIds = dir.childIds.filter((child) => child !== id); delete item.placements[id]; delete item.collapsed[id];
      }
      children.forEach((child) => convert(child, true));
    } else if (!toCanvas && directory) {
      const originals = [...directory.childIds];
      const children = originals;
      const placements = Object.fromEntries(originals.map((child, index) => [children[index], canvas.placements[child] ?? { x: 0, y: 0, source: 'auto' }]));
      // A promoted node can be a reference here. Registration/moving into a
      // document transfers its actual ownership once while retaining other views.
      for (const child of originals.filter((child) => next.nodes[child] && canvas.nodeReferenceIds?.includes(child))) {
        for (const owner of Object.values(next.documents)) if (owner.childNodeIds.includes(child)) {
          owner.childNodeIds = owner.childNodeIds.filter((id) => id !== child); delete owner.placements[child]; touch(owner);
        }
        for (const view of next.canvases) if (!view.nodeReferenceIds?.includes(child)) for (const folder of canvasDirectories(view)) {
          if (!folder.childIds.includes(child)) continue;
          folder.childIds = folder.childIds.filter((id) => id !== child); delete view.placements[child]; view.updatedAt = now;
        }
      }
      // A document child was a reference in the canvas. Reparent its original
      // record once when it becomes a child of a document-owned subgraph.
      children.filter((child) => Boolean(next.documents[child])).forEach(detachDocumentParent);
      next.documents[id] = { documentId: id, kind: 'subgraph', mode: modeOf(canvas), name: directory.name,
        childNodeIds: children.filter((child) => Boolean(next.nodes[child])), childDocumentIds: children.filter((child) => !next.nodes[child]),
        placements, rev: 1,
        metadata: { createdAt: now, updatedAt: now, version: '3.0', description: directory.description } };
      delete canvas.directories[id]; originals.forEach((child) => { delete canvas.placements[child]; }); children.forEach((child) => convert(child, false));
    }
  };
  const relocate = (id: string, parentId: string, anchor: Point) => {
    if (next.documents[parentId] && containsDocument(id)) throw new Error('图文档不能嵌套');
    // Moving an existing canvas entry is a view operation, even when the entry
    // is a promoted shared node or an original ordinary subgraph.
    if (canvasDirectory(canvas, parentId) && canvasDirectory(source, parents.get(id) ?? '')) {
      detachCanvasReference(id); attach(id, parentId, anchor); return;
    }
    if (next.documents[id]?.kind === 'document') {
      // Canvas entries are references. Reparenting the original document must
      // preserve independent references in other canvases.
      if (next.documents[parentId] || state.documents[parents.get(id) ?? '']) detachDocumentParent(id);
      detachCanvasReference(id);
    } else detachEverywhere(id);
    convert(id, Boolean(canvasDirectory(canvas, parentId))); attach(id, parentId, anchor);
  };
  const move = (ids: string[], parentId: string) => {
    checkParent(parentId);
    if (next.documents[parentId] && ids.some(containsDocument)) throw new Error('图文档不能嵌套');
    if (!getMoveTargets(state, source, ids).some((item) => item.id === parentId)) throw new Error('不能移入自身或后代');
    for (const id of normalizeStructureSelection(state, source, ids)) {
      const anchor = world.get(id); if (!anchor) throw new Error('移动对象不存在');
      if (parents.get(id) === parentId) continue;
      relocate(id, parentId, anchor);
    }
  };
  // The shared region allocator handles full footprints at commit time.
  const freeAnchor = (parentId: string, preferred?: Point): Point => preferred ?? origin(parentId);
  const remove = (id: string, cascade: boolean) => {
    const children = [...getChildren(id)];
    if (cascade) children.forEach((child) => {
      // Canvas folders own local nodes/folders and reference whole documents.
      if (next.documents[child]?.kind === 'document') return;
      if (canvasDirectory(canvas, id) && canvas.nodeReferenceIds?.includes(child)) return;
      remove(child, true);
    });
    detachEverywhere(id); delete next.nodes[id]; delete next.documents[id];
    for (const item of next.canvases) { delete item.directories[id]; delete item.placements[id]; delete item.collapsed[id]; }
  };
  let createdId: string | undefined;
  if (command.type === 'duplicate') {
    checkParent(command.parentId);
    if (!parents.has(command.id)) throw new Error('复制对象不在当前画布');
    const target = next.documents[command.parentId] ? undefined : canvas;
    createdId = copyAsSubgraph(next, canvas, command.id, target);
    if (command.name !== undefined) {
      const name = command.name.trim();
      if (!name) throw new Error('名称不能为空');
      const value = next.nodes[createdId] ?? next.documents[createdId] ?? canvas.directories[createdId];
      value.name = name;
    }
    attach(createdId, command.parentId, origin(command.parentId));
  } else if (command.type === 'importDocument') {
    if (state.documents[command.id]?.kind !== 'document') throw new Error('图文档不存在');
    createdId = copyAsSubgraph(next, canvas, command.id, canvas);
    // Measure the whole copied branch, including folded content, before assigning space.
    const position = findFreeDocumentPlacement(next, canvas, canvas.canvasId, createdId, command.point);
    canvasDirectory(canvas, canvas.canvasId).childIds.push(createdId); canvas.placements[createdId] = position;
  } else if (command.type === 'registerDocument') {
    if (!pathRows.some((row) => row.id === command.id && row.kind === 'subgraph')) throw new Error('只能将普通子图注册为图文档');
    if (next.documents[command.id] || containsDocument(command.id)) throw new Error('图文档不能嵌套');
    convert(command.id, false);
    next.documents[command.id].kind = 'document'; touch(next.documents[command.id]); createdId = command.id;
  } else if (command.type === 'createNode' || command.type === 'createSubgraph') {
    checkParent(command.parentId); if (!command.name.trim()) throw new Error('名称不能为空');
    createdId = graphIdAllocator(next)(command.type === 'createSubgraph' && canvasDirectory(canvas, command.parentId) ? `canvas-dir:${canvasId}:` : '');
    if (command.type === 'createNode') {
      if (modeOf(canvas) !== 'design' && command.design !== undefined) throw new Error('探索画布不使用设计节点类型');
      const design = modeOf(canvas) === 'design' ? designData(command.design ?? { type: 'general' }) : undefined;
      if (design && [...(design.memberIds ?? []), ...(design.subjectIds ?? [])].some(id => !pathRows.some(row => row.id === id))) throw new Error('只能关联当前画布中的方案或组合');
      next.nodes[createdId] = { nodeId: createdId, name: command.name.trim(), content: command.content,
        ...(design ? { design } : {}) };
      attach(createdId, command.parentId, freeAnchor(command.parentId, command.point));
    } else {
      const ids = normalizeStructureSelection(state, source, command.ids ?? []);
      if (next.documents[command.parentId] && ids.some(containsDocument)) throw new Error('图文档不能嵌套');
      if (!getMoveTargets(state, source, ids).some((item) => item.id === command.parentId)) throw new Error('不能在选中对象内部创建分组');
      const anchors = ids.map((id) => world.get(id)!);
      const anchor = anchors.length ? { x: Math.min(...anchors.map((point) => point.x)) - RECORD_PADDING,
        y: Math.min(...anchors.map((point) => point.y)) - RECORD_HEADER_HEIGHT - RECORD_PADDING } : freeAnchor(command.parentId, command.point);
      world.set(createdId, anchor);
      if (canvasDirectory(canvas, command.parentId)) canvas.directories[createdId] = { name: command.name.trim(), description: command.content, childIds: [] };
      else next.documents[createdId] = { documentId: createdId, kind: 'subgraph', mode: modeOf(canvas), name: command.name.trim(), childNodeIds: [], childDocumentIds: [], placements: {}, rev: 1,
        metadata: { createdAt: now, updatedAt: now, version: '3.0', description: command.content } };
      attach(createdId, command.parentId, anchor);
      for (const id of ids) {
        relocate(id, createdId, world.get(id)!);
        // Grouping changes the local coordinate system. Keep an existing
        // member's manual intent in the new frame, including overlapping
        // cards the user placed deliberately. Copies have their own placement.
        const oldParent = parents.get(id)!;
        const old = (state.documents[oldParent]?.placements ?? source.placements)[id];
        const grouped = next.documents[createdId]?.placements ?? canvas.placements;
        const local = grouped[id];
        if (local && old && (old.source === 'manual' || old.manualAnchor)) {
          grouped[id] = { ...local, source: old.source, lastManualAt: old.lastManualAt,
            ...(old.manualAnchor ? { manualAnchor: { x: local.x + (old.manualAnchor.x - old.x),
              y: local.y + (old.manualAnchor.y - old.y) } } : {}) };
        }
      }
    }
  } else if (command.type === 'move' || command.type === 'moveCanvasItems' || command.type === 'reparentContent') {
    const selected = normalizeStructureSelection(state, source, command.ids);
    const viewOnly = (id: string) => Boolean(canvasDirectory(source, command.parentId) && canvasDirectory(source, parents.get(id) ?? ''));
    if (command.type === 'moveCanvasItems' && selected.some(id => !viewOnly(id))) throw new Error('调整画布展示只能在画布目录之间移动现有入口；移动原始内容请使用 reparentContent');
    if (command.type === 'reparentContent' && selected.some(viewOnly)) throw new Error('这次操作只改变画布展示位置，请使用 moveCanvasItems');
    move(selected, command.parentId);
  }
  else if (command.type === 'deleteNode') {
    if (!natural.membership.has(command.id) || !next.nodes[command.id]) throw new Error('节点不存在');
    remove(command.id, true);
  } else if (command.type === 'deleteSubgraph') {
    if (!pathRows.some((item) => item.id === command.id && item.kind === 'subgraph')) throw new Error('只能删除子图，不能删除画布根或图文档');
    if (command.mode === 'promote') {
      const parentId = parents.get(command.id)!;
      const children = [...getChildren(command.id)];
      for (const child of children) {
        const pos = next.documents[command.id]?.placements[child] ?? canvas.placements[child] ?? { x: 0, y: 0 };
        const base = world.get(command.id)!;
        const anchor = world.get(child) ?? { x: base.x + RECORD_PADDING + pos.x, y: base.y + RECORD_HEADER_HEIGHT + RECORD_PADDING + pos.y };
        world.set(child, anchor); relocate(child, parentId, anchor);
      }
      remove(command.id, false);
    } else remove(command.id, true);
  }
  canvas.updatedAt = now;
  // Keep independent legacy node references visible once on each canvas.
  next.canvases = next.canvases.map(item => reconcileCanvasReferences(next, item));
  for (const item of next.canvases) {
    if (item.nodeReferenceIds) {
      const localIds = new Set(canvasDirectories(item).flatMap((directory) => directory.childIds));
      item.nodeReferenceIds = item.nodeReferenceIds.filter((id) => localIds.has(id) && Boolean(next.nodes[id]));
    }
    const members = new Set(getStructurePaths(next, item).map((row) => row.id));
    Object.keys(item.placements).forEach((id) => { if (!members.has(id)) delete item.placements[id]; });
    Object.keys(item.collapsed).forEach((id) => { if (!members.has(id)) delete item.collapsed[id]; });
  }
  const cleaned = pruneInvalidEdges(next);
  const placed = (command.type === 'createNode' || command.type === 'createSubgraph') && command.point;
  const frame = placed ? { canvasId, ancestors: new Set(pathRows.find(row => row.id === command.parentId)?.segments.map(segment => segment.id)) }
    : undefined;
  const committed = commitStructure(cleaned, state, placed ? protectedIds : undefined, frame);
  return { state: committed, id: createdId, cleanedEdges: next.edges.length - cleaned.edges.length };
}

/** Detach only this canvas's projection and replace it with an independent local branch. */
function replaceDocumentWithDirectory(state: GraphState, source: CanvasRecord, documentId: string): StructureResult {
  const scope = documentCopyScope(state, source);
  const parentId = scope.membership.parents.get(documentId);
  if (!parentId || state.documents[documentId]?.kind !== 'document') throw new Error('图文档不在当前画布');
  const next = structuredClone(state), canvas = next.canvases.find(c => c.canvasId === source.canvasId)!;
  const mapping = new Map<string, string>();
  const fresh = replaceDocumentEntry(next, source, canvas, parentId, documentId, mapping);
  transferDocumentRelationships(state, next, scope, mapping);
  canvas.updatedAt = new Date().toISOString();
  const committed = commitStructure(next, state);
  mapMembershipEdges(state, committed, [mapping]);
  return { state: committed, id: fresh, identityMap: Object.fromEntries(mapping), detachedCopy: true, cleanedEdges: 0 };
}

function documentCopyScope(state: GraphState, canvas: CanvasRecord) {
  const membership = getCanvasMembership(state, canvas);
  const references = new Set(canvas.nodeReferenceIds);
  const isPrivateLocalNode = (id: string) => Boolean(state.nodes[id]) && membership.members.has(id)
    && !isDocumentOwnedEntity(state, id) && !references.has(id) && !isSubtreeSharedOutsideCanvas(state, canvas.canvasId, id);
  return {
    membership,
    isPrivateLocalNode,
    keepsExternal: (id: string) => membership.members.has(id) || isDocumentOwnedEntity(state, id),
  };
}

function replaceDocumentEntry(next: GraphState, before: CanvasRecord, canvas: CanvasRecord, parentId: string,
  id: string, mapping: Map<string, string>): string {
  const copied = new Map<string, string>();
  const fresh = copyAsSubgraph(next, before, id, canvas, copied);
  const parent = canvasDirectory(canvas, parentId);
  if (!parent) throw new Error('图文档挂载目录无效');
  parent.childIds = parent.childIds.map(child => child === id ? fresh : child);
  canvas.placements[fresh] = { ...(before.placements[id] ?? { x: 0, y: 0, source: 'auto' }) };
  delete canvas.placements[id];
  for (const [old, copy] of copied) {
    mapping.set(old, copy);
    if (before.collapsed[old]) canvas.collapsed[copy] = true;
    delete canvas.collapsed[old];
  }
  return fresh;
}

/** Use the original node fields to rebuild both directions of design references after all copies exist. */
function transferDocumentRelationships(before: GraphState, next: GraphState, scope: ReturnType<typeof documentCopyScope>,
  mapping: Map<string, string>, removedIds: ReadonlySet<string> = new Set(), reconnected = new Set<string>()) {
  const remapped: Record<string, string> = Object.assign(Object.create(null), Object.fromEntries(mapping));
  const keep = (id: string) => mapping.has(id) || (!removedIds.has(id) && scope.keepsExternal(id));
  for (const [oldId, copy] of mapping) {
    const design = before.nodes[oldId]?.design;
    if (!design) continue;
    const refs = (ids: string[]) => [...new Set(ids.filter(keep).map(id => mapping.get(id) ?? id))];
    next.nodes[copy].design = {
      ...design,
      ...(design.memberIds && { memberIds: refs(design.memberIds) }),
      ...(design.subjectIds && { subjectIds: refs(design.subjectIds) }),
    };
  }
  for (const id of scope.membership.members) {
    const node = next.nodes[id], design = node?.design;
    if (!design || ![...design.memberIds ?? [], ...design.subjectIds ?? []].some(ref => mapping.has(ref))
      || mapping.has(id) || !scope.isPrivateLocalNode(id)) continue;
    next.nodes[id] = { ...node, design: remapDesign(design, remapped, true) };
  }
  const edgePositions = new Map(next.edges.map((edge, i) => [edge.edgeId, i]));
  const allocate = graphIdAllocator(next);
  for (const old of before.edges) {
    if (old.removed || old.membershipFor || mapping.has(old.edgeId)) continue;
    const a = mapping.get(old.sourceNodeId), b = mapping.get(old.targetNodeId);
    if (!a && !b) continue;
    const outside = a ? old.targetNodeId : old.sourceNodeId;
    if (!(a && b) && !keep(outside)) continue;
    const reconnect = !(a && b) && scope.isPrivateLocalNode(outside) && !reconnected.has(old.edgeId);
    const edgeId = reconnect ? old.edgeId : allocate();
    const edge = { ...old, edgeId, sourceNodeId: a ?? old.sourceNodeId, targetNodeId: b ?? old.targetNodeId };
    if (reconnect) {
      next.edges[edgePositions.get(old.edgeId)!] = edge;
      reconnected.add(old.edgeId);
    } else next.edges.push(edge);
    mapping.set(old.edgeId, edgeId);
  }
}

function mapMembershipEdges(before: GraphState, after: GraphState, mappings: Iterable<Map<string, string>>) {
  const key = (source: string, target: string) => JSON.stringify([source, target]);
  const edges = new Map(after.edges.filter(e => e.membershipFor).map(e => [key(e.sourceNodeId, e.targetNodeId), e.edgeId]));
  for (const mapping of mappings) for (const edge of before.edges) {
    if (!edge.membershipFor || edge.removed) continue;
    const from = mapping.get(edge.sourceNodeId), to = mapping.get(edge.targetNodeId);
    if (!from && !to) continue;
    const fresh = edges.get(key(from ?? edge.sourceNodeId, to ?? edge.targetNodeId));
    if (fresh) mapping.set(edge.edgeId, fresh);
  }
}

export function analyzeDocumentDeleteImpact(state: GraphState, documentId: string) {
  if (state.documents[documentId]?.kind !== 'document') throw new Error('图文档不存在');
  const { records, nodes } = documentProjection(state, documentId);
  const subtreeSet = new Set([...records, ...nodes]);
  const directFormalCanvases: CanvasRecord[] = [], previewDraftCanvases: CanvasRecord[] = [];
  const coveringScopes: ReturnType<typeof documentCopyScope>[] = [];
  const covered = new Set<string>();
  const external = new Set<string>();
  let affectedCrossEdgeCount = 0, affectedMembershipEdgeCount = 0;
  let affectedInboundDesignRefCount = 0, affectedOutboundDesignRefCount = 0;
  let droppedEdgeCountOnKeepSubgraphs = 0;
  for (const canvas of state.canvases) {
    const scope = documentCopyScope(state, canvas);
    const mounted = [...subtreeSet].filter(id => scope.membership.members.has(id));
    if (!mounted.length) continue;
    if (canvas.isDraft) previewDraftCanvases.push(canvas);
    else {
      directFormalCanvases.push(canvas);
      coveringScopes.push(scope);
      mounted.forEach(id => covered.add(id));
    }
  }
  for (const edge of state.edges) {
    if (edge.removed) continue;
    const a = subtreeSet.has(edge.sourceNodeId), b = subtreeSet.has(edge.targetNodeId);
    if (!a && !b) continue;
    const inside = a ? edge.sourceNodeId : edge.targetNodeId, other = a ? edge.targetNodeId : edge.sourceNodeId;
    if (a !== b) {
      external.add(other);
      if (edge.membershipFor) affectedMembershipEdgeCount++;
      else affectedCrossEdgeCount++;
    }
    if (edge.membershipFor) continue;
    const kept = coveringScopes.some(scope => scope.membership.members.has(inside)
      && (subtreeSet.has(other) ? scope.membership.members.has(other) : scope.keepsExternal(other)));
    if (!kept) droppedEdgeCountOnKeepSubgraphs++;
  }
  for (const node of Object.values(state.nodes)) {
    const internal = nodes.has(node.nodeId);
    for (const ref of [...node.design?.memberIds ?? [], ...node.design?.subjectIds ?? []]) {
      if (internal === nodes.has(ref)) continue;
      external.add(internal ? ref : node.nodeId);
      if (internal) affectedOutboundDesignRefCount++;
      else affectedInboundDesignRefCount++;
    }
  }
  const indirectDocumentIds = new Set<string>();
  for (const id of external) {
    const owner = owningDocumentId(state, id);
    if (owner && owner !== documentId) indirectDocumentIds.add(owner);
  }
  const indirectDocuments = [...indirectDocumentIds].map(id => state.documents[id]);
  const direct = new Set(directFormalCanvases);
  const indirectFormalCanvases = state.canvases.filter(canvas => {
    if (canvas.isDraft || direct.has(canvas)) return false;
    const { members } = getCanvasMembership(state, canvas);
    return [...external].some(id => members.has(id));
  });
  const affectedDesignRefCount = affectedInboundDesignRefCount + affectedOutboundDesignRefCount;
  return {
    directFormalCanvases, previewDraftCanvases, indirectDocuments, indirectFormalCanvases,
    uncoveredOwnedNodeCount: [...nodes].filter(id => !covered.has(id)).length,
    uncoveredOwnedSubgraphCount: [...records].filter(id => id !== documentId && !covered.has(id)).length,
    droppedEdgeCountOnKeepSubgraphs, affectedCrossEdgeCount, affectedMembershipEdgeCount,
    affectedInboundDesignRefCount, affectedOutboundDesignRefCount, affectedDesignRefCount,
    hasAnyExternalImpact: Boolean(directFormalCanvases.length || indirectDocuments.length || indirectFormalCanvases.length
      || affectedCrossEdgeCount || affectedMembershipEdgeCount || affectedDesignRefCount),
  };
}

function destroyDocument(before: GraphState, documentId: string, mode: 'keepSubgraphs' | 'purge'): StructureResult {
  const impact = analyzeDocumentDeleteImpact(before, documentId);
  const { records, nodes } = documentProjection(before, documentId);
  const subtree = new Set([...records, ...nodes]);
  const direct = new Set(impact.directFormalCanvases);
  const next = structuredClone(before);
  const mappings = new Map<string, Map<string, string>>();
  const reconnected = new Set<string>();
  const now = new Date().toISOString();
  for (const [i, oldCanvas] of before.canvases.entries()) {
    const canvas = next.canvases[i];
    if (mode === 'keepSubgraphs' && direct.has(oldCanvas)) {
      const mapping = new Map<string, string>();
      for (const [parent, dir] of canvasDirectoryEntries(oldCanvas)) for (const id of dir.childIds) {
        if (subtree.has(id)) replaceDocumentEntry(next, oldCanvas, canvas, parent, id, mapping);
      }
      transferDocumentRelationships(before, next, documentCopyScope(before, oldCanvas), mapping, subtree, reconnected);
      mappings.set(canvas.canvasId, mapping);
      canvas.updatedAt = now;
    }
    const remove = (ids: string[]) => ids.filter(id => !subtree.has(id));
    for (const dir of canvasDirectories(canvas)) {
      const retained = remove(dir.childIds);
      if (retained.length !== dir.childIds.length) { dir.childIds = retained; canvas.updatedAt = now; }
    }
    for (const table of [canvas.directories, canvas.placements, canvas.collapsed]) for (const id of Object.keys(table)) {
      if (subtree.has(id)) { delete table[id]; canvas.updatedAt = now; }
    }
    if (canvas.nodeReferenceIds) {
      const retained = remove(canvas.nodeReferenceIds);
      if (retained.length !== canvas.nodeReferenceIds.length) { canvas.nodeReferenceIds = retained; canvas.updatedAt = now; }
    }
  }

  records.forEach(id => { delete next.documents[id]; });
  nodes.forEach(id => { delete next.nodes[id]; });
  const touchedDocuments = new Set<string>();
  for (const node of Object.values(next.nodes)) {
    const design = node.design;
    if (!design || ![...design.memberIds ?? [], ...design.subjectIds ?? []].some(ref => nodes.has(ref))) continue;
    node.design = {
      ...design,
      ...(design.memberIds && { memberIds: design.memberIds.filter(id => !nodes.has(id)) }),
      ...(design.subjectIds && { subjectIds: design.subjectIds.filter(id => !nodes.has(id)) }),
    };
    const owner = owningDocumentId(before, node.nodeId);
    if (owner) touchedDocuments.add(owner);
  }
  for (const id of touchedDocuments) { next.documents[id].rev++; next.documents[id].metadata.updatedAt = now; }
  next.canvases = next.canvases.map(canvas => reconcileCanvasReferences(next, canvas));
  const cleaned = pruneInvalidEdges(next);
  const committed = commitStructure(cleaned, before);
  mapMembershipEdges(before, committed, mappings.values());
  return {
    state: committed,
    cleanedEdges: next.edges.length - cleaned.edges.length,
    identityMapsByCanvas: Object.fromEntries([...mappings].map(([id, mapping]) => [id, Object.fromEntries(mapping)])),
    affectedFormalCanvasIds: [...impact.directFormalCanvases, ...impact.indirectFormalCanvases].map(canvas => canvas.canvasId),
  };
}
