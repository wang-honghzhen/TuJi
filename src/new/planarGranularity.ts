import { canvasDirectory } from '../v3/canvas';
import { buildRenderModel, fallbackPlacementAt, type EdgeVisibilityOptions } from '../v3/layout';
import { nodeGeometry } from '../v3/nodeGeometry';
import { presentationPlacement } from '../v3/presentationLayout';
import { RectangleIndex } from '../v3/rectangleIndex';
import { nearestRegionSpace } from '../v3/regionLayout';
import { COLLAPSED_HEIGHT, NODE_HEIGHT, NODE_WIDTH, PLANAR_HEADER_HEIGHT, RECORD_MIN_WIDTH, RECORD_PADDING,
  type CanvasRecord, type GraphState, type Point, type Rect } from '../v3/types';
import { groupExpanded, projectGranularity, relationSettings, type CanvasGranularity, type GranularityIndex,
  type GranularityProjection, type ObservationScope, type ProjectGranularityOptions, type SubgraphRelation } from './canvasGranularity';

interface PlanarProjection extends GranularityProjection {
  foldedBeforeScope?: ReadonlySet<string>;
}

/** A planar group is an enclosing frame. Keep a folded frame as the visible
 * representative of every endpoint inside it, including manually opened descendants. */
export function projectPlanarGranularity(index: GranularityIndex, state: CanvasGranularity, selection: ReadonlySet<string>,
  scope: ObservationScope = 'all', visibility: EdgeVisibilityOptions = {}, options: ProjectGranularityOptions = {}): PlanarProjection {
  const projection = projectGranularity(index, state, selection, scope, visibility, options);
  const scene = finalizeFoldedAndSingleRelations(index, projection, projection.collapsedGroupIds, scope === 'neighbors' ? { state, selection } : undefined);
  if (scope === 'all') return scene;
  const expansion = new Map<string,boolean>(), before = new Set(scene.collapsedGroupIds);
  for (const id of scene.groupIds) if (!groupExpanded(index, state, id, expansion)) before.add(id);
  return before.size === scene.collapsedGroupIds.size ? scene : { ...scene, foldedBeforeScope: before };
}

/** A local fold closes the entire branch in every view. The spatial overview
 * can still show all the coarse shells after a global switch to coarse detail. */
export function projectSpatialGranularity(index: GranularityIndex, state: CanvasGranularity, selection: ReadonlySet<string>,
  scope: ObservationScope = 'all', visibility: EdgeVisibilityOptions = {}, mode: 'layered' | 'sphere' = 'layered',
  options: ProjectGranularityOptions = {}): GranularityProjection {
  const scene = projectGranularity(index, state, selection, scope, visibility, options);
  const folded = mode === 'layered' && scope === 'all' && !state.defaultExpanded
    ? new Set([...scene.collapsedGroupIds].filter(id => state.groups[id]?.expanded === false)) : scene.collapsedGroupIds;
  return finalizeFoldedAndSingleRelations(index, scene, folded, scope === 'neighbors' ? { state, selection } : undefined);
}

function finalizeFoldedAndSingleRelations(index: GranularityIndex, scene: GranularityProjection, folded: ReadonlySet<string>,
  neighborhood?: { state: CanvasGranularity; selection: ReadonlySet<string> }): GranularityProjection {
  const representatives = new Map<string, string>();
  function frame(id: string): string {
    if (!folded.size) return id;
    const cached = representatives.get(id);
    if (cached !== undefined) return cached;
    const parent = index.parents.get(id);
    // The canvas has no enclosing card. Its direct subgraphs remain accessible
    // in the all-folded overview, even when root-level nodes are folded.
    const outer = parent && parent !== index.rootId ? frame(parent) : undefined;
    const result = outer && (outer !== parent || folded.has(outer)) ? outer : id;
    representatives.set(id, result);
    return result;
  }
  const groupIds = folded.size ? new Set([...scene.groupIds].map(frame)) : scene.groupIds;
  const collapsedGroupIds = folded.size ? new Set([...scene.collapsedGroupIds].filter(id => groupIds.has(id))) : scene.collapsedGroupIds;
  const nodeIds = folded.size
    ? new Set([...scene.nodeIds].filter(id => {
      const parent = index.parents.get(id)!;
      return groupIds.has(parent) && !folded.has(parent);
    }))
    : scene.nodeIds;
  const representative = (id: string) => index.nodeIds.has(id) && !nodeIds.has(id) ? frame(index.parents.get(id)!) : frame(id);
  const edgeEndpoints = new Map<string, readonly [string, string]>(scene.edgeEndpoints ?? []);
  const hiddenMembers = new Map<string, string[]>();
  const edges = folded.size
    ? scene.edges.filter(edge => {
      const source = representative(edge.sourceNodeId), target = representative(edge.targetNodeId);
      if (source === edge.sourceNodeId && target === edge.targetNodeId) return true;
      const relationId = index.relationOfEdge.get(edge.edgeId);
      const setting = relationId && neighborhood ? relationSettings(neighborhood.state, relationId) : undefined;
      if (source !== target && (neighborhood?.selection.has(edge.edgeId) || setting?.mode === 'expanded' ||
        setting?.mode === 'partial' && setting.memberIds?.includes(edge.edgeId))) {
        edgeEndpoints.set(edge.edgeId, [source, target]);
        return true;
      }
      if (relationId) {
        const members = hiddenMembers.get(relationId);
        if (members) members.push(edge.edgeId); else hiddenMembers.set(relationId, [edge.edgeId]);
      }
      return false;
    })
    : [...scene.edges];
  const residual = new Map(scene.relations.map(relation => [relation.id, relation]));
  for (const [id, hidden] of hiddenMembers) {
    const original = index.relations.get(id);
    if (!original) continue;
    const members = new Set([...(residual.get(id)?.memberEdgeIds ?? []), ...hidden]);
    const memberEdgeIds = original.memberEdgeIds.filter(member => members.has(member));
    residual.set(id, { ...original, memberEdgeIds, relationCount: memberEdgeIds.length });
  }
  const relationBuckets = new Map<string, { sourceSubgraphId: string; targetSubgraphId: string; directed: boolean; items: SubgraphRelation[] }>();
  for (const relation of residual.values()) {
    let sourceSubgraphId = frame(relation.sourceSubgraphId), targetSubgraphId = frame(relation.targetSubgraphId);
    if (sourceSubgraphId === targetSubgraphId) continue;
    if (!relation.directed && sourceSubgraphId > targetSubgraphId) {
      [sourceSubgraphId, targetSubgraphId] = [targetSubgraphId, sourceSubgraphId];
    }
    const key = JSON.stringify([sourceSubgraphId, targetSubgraphId, relation.directed]);
    let bucket = relationBuckets.get(key);
    if (!bucket) {
      relationBuckets.set(key, bucket = { sourceSubgraphId, targetSubgraphId, directed: relation.directed, items: [] });
    }
    bucket.items.push(relation);
  }
  const existingEdgeIds = new Set(edges.map(e => e.edgeId));
  const relations: SubgraphRelation[] = [];
  for (const { sourceSubgraphId, targetSubgraphId, directed, items } of relationBuckets.values()) {
    const memberSet = new Set<string>();
    const summaries = new Set<string>();
    for (const item of items) {
      for (const edgeId of item.memberEdgeIds) memberSet.add(edgeId);
      if (item.summary) summaries.add(item.summary);
    }
    const memberEdgeIds = [...memberSet];
    if (memberEdgeIds.length === 0) continue;

    // Unified M5 rule: a post-merge residual of exactly 1 edge renders directly as that
    // original edge (mapped to visible representatives if folded) instead of a `(1)` bubble.
    if (memberEdgeIds.length === 1) {
      const onlyEdgeId = memberEdgeIds[0];
      const origEdge = index.edgesById.get(onlyEdgeId);
      if (origEdge && !existingEdgeIds.has(onlyEdgeId)) {
        const src = representative(origEdge.sourceNodeId);
        const dst = representative(origEdge.targetNodeId);
        if (src !== dst) {
          existingEdgeIds.add(onlyEdgeId);
          edges.push(origEdge);
          if (src !== origEdge.sourceNodeId || dst !== origEdge.targetNodeId) {
            edgeEndpoints.set(onlyEdgeId, [src, dst]);
          }
        }
      }
      continue;
    }

    if (items.length === 1) {
      const only = items[0];
      relations.push(sourceSubgraphId === only.sourceSubgraphId && targetSubgraphId === only.targetSubgraphId && memberEdgeIds.length === only.memberEdgeIds.length
        ? only : { ...only, sourceSubgraphId, targetSubgraphId, memberEdgeIds, relationCount: memberEdgeIds.length });
      continue;
    }
    let id = 'folded-relation:' + JSON.stringify([sourceSubgraphId, targetSubgraphId, directed]);
    while (index.edgesById.has(id) || index.relations.has(id) || index.groupIds.has(id) || index.nodeIds.has(id)) id += '#';
    relations.push({
      id,
      sourceSubgraphId,
      targetSubgraphId,
      directed,
      memberEdgeIds,
      relationCount: memberEdgeIds.length,
      summary: summaries.size === 1 ? [...summaries][0] : undefined,
    });
  }
  return {
    ...scene,
    nodeIds,
    groupIds,
    collapsedGroupIds,
    edges,
    relations,
    edgeEndpoints: edgeEndpoints.size ? edgeEndpoints : undefined,
  };
}

/** Spatial routers and ports use the visible frames, while layout, ownership,
 * original direction and the complete member lists remain tied to the graph. */
export function visibleRelationIndex(index: GranularityIndex, scene: GranularityProjection): GranularityIndex {
  let relations: Map<string, SubgraphRelation> | undefined;
  for (const relation of scene.relations) {
    const { id, sourceSubgraphId, targetSubgraphId } = relation;
    const pair = index.relations.get(id);
    if (!pair || sourceSubgraphId !== pair.sourceSubgraphId || targetSubgraphId !== pair.targetSubgraphId) {
      relations ??= new Map(index.relations);
      relations.set(id, pair ? { ...pair, sourceSubgraphId, targetSubgraphId } : relation);
    }
  }
  return relations ? { ...index, relations } : index;
}

const compactFrame: Rect = { x: 0, y: 0, width: NODE_WIDTH, height: NODE_HEIGHT };
type ViewOffsets = NonNullable<CanvasRecord['presentationPlacements']>;

/** A dragged object uses its requested anchor, even if the drop matches the
 * canonical coordinates underneath a previous expansion offset. */
export function withoutPlanarOffsets(settings: CanvasGranularity, ids: readonly string[]): CanvasGranularity {
  const offsets = settings.planarPlacements;
  if (!offsets || !ids.some(id => Object.hasOwn(offsets, id))) return settings;
  const remaining = { ...offsets };
  for (const id of ids) delete remaining[id];
  return { ...settings, planarPlacements: remaining };
}

/** Measure from the currently drawn child rectangles. The same local coordinate
 * system is used by edge routing, headers, dragging and expansion avoidance. */
function measurePlanarFrames(graph: GraphState, canvas: CanvasRecord, parents: ReadonlyMap<string, string>,
  folded: ReadonlySet<string>, offsets?: ViewOffsets, visible?: ReadonlySet<string>, previousFrames?: ReadonlyMap<string, Rect>) {
  const frames = new Map<string, Rect>(), positions = new Map<string, Point>();
  let adjusted = offsets;
  const rootId = canvas.canvasId;
  function measure(id: string): Rect {
    if (graph.nodes[id]) return nodeGeometry(graph.nodes[id]);
    if (id !== rootId && folded.has(id)) {
      frames.set(id, compactFrame);
      return compactFrame;
    }
    const root = id === rootId, doc = graph.documents[id];
    const children = canvasDirectory(canvas, id)?.childIds ?? (doc ? [...doc.childNodeIds, ...doc.childDocumentIds] : []);
    const order = root ? children : children.filter(child => !canvas.excludedDocumentIds?.includes(child)).sort();
    const placements = doc?.placements ?? canvas.placements;
    let left = 0, top = 0, right = 0, bottom = 0;
    const siblings = [];
    for (let i = 0; i < order.length; i++) {
      const child = order[i];
      if (parents.get(child) !== id || (visible && !visible.has(child)) || (root && folded.has(id) && graph.nodes[child])) continue;
      const base = placements[child] ?? fallbackPlacementAt(i);
      const override = offsets?.[child];
      const pos = override && override.parentId === id && override.baseX === base.x && override.baseY === base.y
        ? override : presentationPlacement(canvas, child, id, base);
      const frame = measure(child);
      const rect = { ...frame, x: pos.x + frame.x, y: pos.y + frame.y };
      const old = previousFrames?.get(child);
      const grew = previousFrames && !graph.nodes[child] && !folded.has(child)
        && (!old || rect.width > old.width || rect.height > old.height);
      siblings.push({ child, base, rect, frame, grew });
    }
    if (siblings.some(sibling => sibling.grew)) {
      // Fixed neighbours are indexed first. A bulk expansion visits each
      // sibling set once and only searches for free space on an actual collision.
      const occupied = new RectangleIndex(siblings.filter(s => !s.grew).map(s => s.rect));
      for (const { child, rect, base, frame, grew } of siblings) {
        if (!grew) continue;
        if (occupied.collides(rect)) {
          const position = nearestRegionSpace(rect, rect, occupied, root);
          Object.assign(rect, position);
          if (adjusted === offsets) adjusted = Object.assign(Object.create(null), offsets);
          adjusted![child] = { x: position.x - frame.x, y: position.y - frame.y, parentId: id, baseX: base.x, baseY: base.y };
        }
        occupied.add(rect);
      }
    }
    for (const { child, rect, frame } of siblings) {
      positions.set(child, { x: rect.x - frame.x, y: rect.y - frame.y });
      // Legacy negative local coordinates expand the enclosing frame to the
      // left/top. Preserve the children's spacing and their draggable anchors.
      left = Math.min(left, rect.x); top = Math.min(top, rect.y);
      right = Math.max(right, rect.x + rect.width); bottom = Math.max(bottom, rect.y + rect.height);
    }
    const result = { x: left, y: top, width: Math.max(RECORD_MIN_WIDTH, right - left + RECORD_PADDING * 2),
      height: Math.max(COLLAPSED_HEIGHT, bottom - top + PLANAR_HEADER_HEIGHT + RECORD_PADDING * 2) };
    frames.set(id, result);
    return result;
  }
  measure(rootId);
  return { frames, positions, adjusted };
}

export function adjustPlanarExpansion(graph: GraphState, canvas: CanvasRecord, index: GranularityIndex,
  previous: CanvasGranularity, next: CanvasGranularity): CanvasGranularity {
  if (previous.defaultExpanded === next.defaultExpanded && previous.groups === next.groups) return next;
  const oldFolded = new Set<string>(), folded = new Set<string>();
  const before = new Map<string, boolean>(), after = new Map<string, boolean>();
  let opening = false;
  for (const id of index.groupIds) {
    if (!groupExpanded(index, previous, id, before)) oldFolded.add(id);
    if (!groupExpanded(index, next, id, after)) folded.add(id);
    else if (oldFolded.has(id)) opening = true;
  }
  if (!opening) return next;
  const old = measurePlanarFrames(graph, canvas, index.parents, oldFolded, previous.planarPlacements);
  const { adjusted } = measurePlanarFrames(graph, canvas, index.parents, folded, next.planarPlacements, undefined, old.frames);
  return adjusted === next.planarPlacements ? next : { ...next, planarPlacements: adjusted };
}

export function buildPlanarGranularityModel(graph: GraphState, canvas: CanvasRecord, scene: PlanarProjection,
  parents: ReadonlyMap<string, string>, offsets?: ViewOffsets) {
  const visibleIds = new Set([...scene.nodeIds, ...scene.groupIds]);
  const compactGroups = scene.collapsedGroupIds;
  // A temporarily opened frame can cover the foreign endpoint it just
  // exposed. Resolve these new collisions without persisting scope offsets.
  const before = scene.foldedBeforeScope && measurePlanarFrames(graph, canvas, parents, scene.foldedBeforeScope, offsets, visibleIds);
  const { frames, positions } = measurePlanarFrames(graph, canvas, parents, compactGroups, offsets, visibleIds, before?.frames);
  return buildRenderModel(graph, canvas, {
    zoom: 1, visibleIds, deferRouting: true, projection: { edges: scene.edges, edgeEndpoints: scene.edgeEndpoints, compactGroups, frames, positions },
  });
}
