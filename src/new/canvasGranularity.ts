import { canvasDirectoryEntries } from '../v3/canvas';
import { canvasEdgeScope, getCanvasMembership, type CanvasEdgeScope } from '../v3/hierarchyIndex';
import { isEdgeScopeVisible, type EdgeVisibilityOptions } from '../v3/layout';
import type { CanvasRecord, GraphEdge, GraphState } from '../v3/types';

export type ObservationScope = 'all' | 'selected' | 'neighbors';
export interface GroupSettings {
  expanded?: boolean;
  internalEdges?: boolean;
  /** One-hop focus for this group's direct contents. Null removes the restriction. */
  focusNodeId?: string | null;
}
export interface RelationSettings {
  mode: 'aggregate' | 'expanded' | 'partial' | 'hidden';
  memberIds?: readonly string[];
}
export interface CanvasGranularity {
  defaultExpanded: boolean;
  defaultRelation: 'aggregate' | 'expanded';
  groups: Record<string, GroupSettings>;
  relations: Record<string, RelationSettings>;
  /** Canvas-local offsets calculated when opening planar regions. */
  planarPlacements?: CanvasRecord['presentationPlacements'];
}
export interface SubgraphRelation {
  id: string;
  sourceSubgraphId: string;
  targetSubgraphId: string;
  directed: boolean;
  memberEdgeIds: string[];
  relationCount: number;
  summary?: string;
}
export interface GranularityIndex {
  rootId: string;
  parents: Map<string, string>;
  children: Map<string, string[]>;
  groupIds: Set<string>;
  nodeIds: Set<string>;
  edgesById: Map<string, GraphEdge>;
  relations: Map<string, SubgraphRelation>;
  relationOfEdge: Map<string, string>;
  edgeScopes: Map<string, CanvasEdgeScope>;
  incidentEdges: Map<string, GraphEdge[]>;
}
export interface GranularityProjection {
  nodeIds: Set<string>;
  groupIds: Set<string>;
  collapsedGroupIds: Set<string>;
  edges: GraphEdge[];
  /** Display representatives of disclosed edges whose original endpoints are folded. */
  edgeEndpoints?: ReadonlyMap<string, readonly [sourceId: string, targetId: string]>;
  /** Each residual summary lists exactly the members it represents in this frame. */
  relations: SubgraphRelation[];
  budgetedCrossEdges?: number;
  /** Neighbors-mode pagination metadata when external 1-hop neighbors exceed the page cap. */
  totalExternalNeighbors?: number;
  hiddenExternalNeighbors?: number;
}

export function projectedEdgeEndpoints(scene: GranularityProjection, edge: GraphEdge): readonly [string, string] {
  return scene.edgeEndpoints?.get(edge.edgeId) ?? [edge.sourceNodeId, edge.targetNodeId];
}

export function createGranularity(canvas: CanvasRecord): CanvasGranularity {
  return {
    defaultExpanded: true, defaultRelation: 'aggregate', relations: {},
    groups: Object.fromEntries(Object.keys(canvas.collapsed ?? {}).map(id => [id, { expanded: false }])),
  };
}

function lookup<T>(values: Record<string, T>, id: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(values, id) ? values[id] : undefined;
}

export function groupSettings(state: CanvasGranularity, id: string) {
  const own = lookup(state.groups, id);
  return { expanded: own?.expanded ?? state.defaultExpanded, internalEdges: own?.internalEdges ?? true, focusNodeId: own?.focusNodeId ?? null };
}

/** The same inherited switch applies even while an observation scope hides this group. */
export function groupExpanded(index:GranularityIndex,state:CanvasGranularity,id:string,cache?:Map<string,boolean>):boolean {
  const cached=cache?.get(id);
  if(cached!==undefined)return cached;
  const parent=index.parents.get(id);
  const own=lookup(state.groups,id)?.expanded;
  const value=own??(state.defaultExpanded&&(!parent||groupExpanded(index,state,parent,cache)));
  cache?.set(id,value);
  return value;
}

export function relationSettings(state: CanvasGranularity, id: string): RelationSettings {
  return lookup(state.relations, id) ?? { mode: state.defaultRelation };
}

export function updateGroup(state: CanvasGranularity, id: string, patch: GroupSettings): CanvasGranularity {
  return { ...state, groups: { ...state.groups, [id]: { ...lookup(state.groups, id), ...patch } } };
}
export function updateRelation(state: CanvasGranularity, id: string, config: RelationSettings): CanvasGranularity {
  return { ...state, relations: { ...state.relations, [id]: config.mode === 'partial'
    ? { mode: 'partial', memberIds: [...new Set(config.memberIds)] } : { mode: config.mode } } };
}
export function setAllGroups(state: CanvasGranularity, expanded: boolean): CanvasGranularity {
  // Global contents toggles must preserve local edge visibility and one-hop scopes.
  const groups: Record<string, GroupSettings> = Object.create(null);
  for (const [id, { expanded: _expanded, ...other }] of Object.entries(state.groups)) {
    if (Object.keys(other).length) groups[id] = other;
  }
  return { ...state, groups, defaultExpanded: expanded };
}
/** A global toggle reflects every non-hidden pair, including local overrides. */
export function crossAggregationState(index: GranularityIndex, state: CanvasGranularity): boolean | 'mixed' {
  let eligible = 0;
  let aggregateCount = 0;
  for (const [id, rel] of index.relations) {
    const mode = relationSettings(state, id).mode;
    if (mode === 'hidden') continue;
    if (rel.relationCount < 2) continue;
    eligible++;
    if (mode === 'partial') return 'mixed';
    if (mode === 'aggregate') aggregateCount++;
  }
  if (!eligible) return state.defaultRelation === 'aggregate';
  if (aggregateCount === 0) return false;
  return aggregateCount === eligible ? true : 'mixed';
}
export function setAllRelations(state: CanvasGranularity, mode: CanvasGranularity['defaultRelation']): CanvasGranularity {
  // Preserve explicit `hidden` overrides when toggling global cross-edge aggregation.
  const relations: Record<string, RelationSettings> = Object.create(null);
  for (const [id, config] of Object.entries(state.relations)) {
    if (config.mode === 'hidden') relations[id] = config;
  }
  return { ...state, relations, defaultRelation: mode };
}

/** Explicit navigation, including references from search or a presentation, may
 * reveal one member of a coarse relation without expanding its other members. */
export function revealCanvasObjects(index:GranularityIndex, state:CanvasGranularity, ids:readonly string[]):CanvasGranularity {
  let next=state;
  for(const id of ids){
    const pairId=index.relationOfEdge.get(id);
    if(pairId){
      const setting=relationSettings(next,pairId);
      if(setting.mode==='expanded'||setting.mode==='partial'&&setting.memberIds?.includes(id))continue;
      const pair=index.relations.get(pairId)!;
      const picked=new Set(setting.mode==='partial'?setting.memberIds:[]);
      picked.add(id);
      const members=pair.memberEdgeIds.filter(member=>picked.has(member));
      next=updateRelation(next,pairId,members.length===pair.relationCount?
        {mode:'expanded'}:{mode:'partial',memberIds:members});
    }else{
      const edge=index.edgesById.get(id);
      for(const endpoint of edge?[edge.sourceNodeId,edge.targetNodeId]:[id]){
        const owner=index.parents.get(endpoint);
        if(index.nodeIds.has(endpoint)&&owner&&!groupExpanded(index,next,owner))next=updateGroup(next,owner,{expanded:true});
      }
    }
  }
  return next;
}

/** In the planar view each ancestor is a physical container. Locating an
 * object must open that chain even when the original edge was already shown. */
export function openPlanarAncestors(index: GranularityIndex, state: CanvasGranularity, ids: Iterable<string>, localFoldsOnly = false,
  preserveFold?: string) {
  let next = state;
  const opened = new Set<string>();
  for (const id of ids) {
    const edge = index.edgesById.get(id);
    for (const endpoint of edge ? [edge.sourceNodeId, edge.targetNodeId] : [id]) {
      let shielded = false;
      if (preserveFold) {
        for (let current: string | undefined = endpoint; current; current = index.parents.get(current)) {
          if (current === preserveFold) { shielded = true; break; }
        }
      }
      // Disclosing a neighbor can open its far end while keeping the focus folded.
      if (shielded) continue;
      let group = index.parents.get(endpoint);
      const chain: string[] = [];
      while (group && !opened.has(group)) {
        // Top-level subgraphs still have a card in the coarse overview.
        if (group === index.rootId && !(index.nodeIds.has(endpoint) && index.parents.get(endpoint) === group)) break;
        chain.push(group);
        opened.add(group);
        group = index.parents.get(group);
      }
      for (const ancestor of chain.reverse()) {
        const closed = localFoldsOnly ? lookup(next.groups, ancestor)?.expanded === false : !groupExpanded(index, next, ancestor);
        if (closed) next = updateGroup(next, ancestor, { expanded: true });
      }
    }
  }
  return next;
}

export function revealPlanarObjects(index: GranularityIndex, state: CanvasGranularity, ids: readonly string[], localFoldsOnly = false) {
  return revealCanvasObjects(index, openPlanarAncestors(index, state, ids, localFoldsOnly), ids);
}

/** Uses actual mounted ownership, even when the existing 2D model has folded
 * descendants into representatives. No projection is stored in GraphState. */
export function buildGranularityIndex(graph: GraphState, canvas: CanvasRecord): GranularityIndex {
  const membership = getCanvasMembership(graph, canvas);
  const children = new Map<string, string[]>();
  for (const [id, parent] of membership.parents) {
    const siblings = children.get(parent);
    if (siblings) siblings.push(id); else children.set(parent, [id]);
  }
  const groupIds = new Set<string>(), nodeIds = new Set<string>();
  for (const id of membership.members) (graph.nodes[id] ? nodeIds : groupIds).add(id);
  const endpoints = new Set([...Object.keys(graph.nodes), ...Object.keys(graph.documents)]);
  for (const record of graph.canvases) for (const [id] of canvasDirectoryEntries(record)) endpoints.add(id);
  const occupied = new Set([...endpoints, ...graph.edges.map(e => e.edgeId)]);
  const edgesById = new Map<string, GraphEdge>(), edgeScopes = new Map<string, CanvasEdgeScope>();
  const relations = new Map<string, SubgraphRelation>(), relationOfEdge = new Map<string,string>();
  const batches = new Map<string, SubgraphRelation>(), incidentEdges = new Map<string, GraphEdge[]>();
  const owner = (id: string) => groupIds.has(id) ? id : membership.parents.get(id);
  for (const edge of graph.edges) {
    const { sourceNodeId: a, targetNodeId: b, edgeId } = edge;
    if (edge.removed || (!membership.members.has(a) && !membership.members.has(b))) continue;
    if (!endpoints.has(a) || !endpoints.has(b)) continue;
    edgesById.set(edgeId, edge);
    const scope = canvasEdgeScope(graph, membership, edge);
    edgeScopes.set(edgeId, scope);
    for (const id of a === b ? [a] : [a,b]) {
      const list = incidentEdges.get(id);
      if (list) list.push(edge); else incidentEdges.set(id, [edge]);
    }
    let from = owner(a), to = owner(b);
    // Design membership is structural; it never contributes to a knowledge relation count.
    if (scope !== 'cross' || edge.membershipFor || !from || !to || from === to) continue;
    if (!edge.directed && from > to) [from,to] = [to,from];
    const key = JSON.stringify([from,to,edge.directed]);
    let batch = batches.get(key);
    if (!batch) {
      let id = 'spatial-group:' + key;
      while (occupied.has(id)) id += '#';
      occupied.add(id);
      batch = { id, sourceSubgraphId: from, targetSubgraphId: to, directed: edge.directed, memberEdgeIds: [], relationCount: 0 };
      batches.set(key,batch); relations.set(id,batch);
    }
    batch.memberEdgeIds.push(edgeId); batch.relationCount++;
    relationOfEdge.set(edgeId,batch.id);
  }
  return { rootId: canvas.canvasId, parents: membership.parents, children, groupIds, nodeIds, edgesById, edgeScopes, relations, relationOfEdge, incidentEdges };
}

export interface ProjectGranularityOptions {
  /** Max external 1-hop neighbor nodes to display in `neighbors` mode before paging (undefined/Infinity = all). */
  neighborLimit?: number;
  /** Optional base selection anchors when `neighbors` is overlaid inside `selected` scope (strict subset closure). */
  subsetSelection?: ReadonlySet<string>;
}

/** Neighbors mode focuses strictly on a single node or original knowledge edge (subgraphs use Selected scope). */
export function isNeighborsEligibleFocus(index: GranularityIndex, id: string | null | undefined): boolean {
  if (!id) return false;
  if (index.nodeIds.has(id)) return true;
  const edge = index.edgesById.get(id);
  return Boolean(edge && !edge.membershipFor);
}

/** Compute the strict semantic closure (entities + explicit edges) for a `selected` scope anchor set. */
export function computeSelectedClosure(
  index: GranularityIndex,
  state: CanvasGranularity,
  selection: ReadonlySet<string>,
  visibility: EdgeVisibilityOptions = {},
): { entities: Set<string>; explicitEdges: Set<string> } {
  const { parents } = index;
  function edgeIsEnabled(edge: GraphEdge) {
    const kind = index.edgeScopes.get(edge.edgeId)!;
    if (!isEdgeScopeVisible(kind, edge.edgeId, visibility)) return false;
    if (kind === 'internal' && lookup(state.groups, parents.get(edge.sourceNodeId)!)?.internalEdges === false) return false;
    const relationId = index.relationOfEdge.get(edge.edgeId);
    return !relationId || relationSettings(state, relationId).mode !== 'hidden';
  }
  const localScopes = new Map<string, Set<string>>();
  for (const [group, config] of Object.entries(state.groups)) {
    const seed = config.focusNodeId;
    if (!seed || !index.nodeIds.has(seed)) continue;
    const allowed = new Set([seed]);
    for (const edge of index.incidentEdges.get(seed) ?? []) {
      if (edge.membershipFor || !edgeIsEnabled(edge)) continue;
      allowed.add(edge.sourceNodeId);
      allowed.add(edge.targetNodeId);
    }
    localScopes.set(group, allowed);
  }
  const inLocalScope = (id: string) => localScopes.get(parents.get(id)!)?.has(id) !== false;
  const entities = new Set<string>();
  const explicitEdges = new Set<string>();
  function addSubtree(groupId: string) {
    const stack = [groupId];
    while (stack.length) {
      const id = stack.pop()!;
      if (entities.has(id)) continue;
      if (index.groupIds.has(id)) {
        entities.add(id);
        for (const child of index.children.get(id) ?? []) stack.push(child);
      } else if (index.nodeIds.has(id) && inLocalScope(id)) {
        entities.add(id);
      }
    }
  }
  for (const id of selection) {
    if (index.nodeIds.has(id)) {
      if (inLocalScope(id)) entities.add(id);
    } else if (index.groupIds.has(id)) {
      addSubtree(id);
    } else {
      const edge = index.edgesById.get(id);
      if (edge && !edge.membershipFor && edgeIsEnabled(edge)) {
        explicitEdges.add(id);
        for (const end of [edge.sourceNodeId, edge.targetNodeId]) {
          if (index.nodeIds.has(end) && inLocalScope(end)) entities.add(end);
          else if (index.groupIds.has(end)) entities.add(end);
        }
        continue;
      }
      const rel = index.relations.get(id);
      if (rel && relationSettings(state, id).mode !== 'hidden') {
        for (const memberId of rel.memberEdgeIds) {
          const member = index.edgesById.get(memberId);
          if (!member || member.membershipFor || !edgeIsEnabled(member)) continue;
          explicitEdges.add(memberId);
          for (const end of [member.sourceNodeId, member.targetNodeId]) {
            if (index.nodeIds.has(end) && inLocalScope(end)) entities.add(end);
          }
        }
      }
    }
  }
  return { entities, explicitEdges };
}

export function projectGranularity(index: GranularityIndex, state: CanvasGranularity, selection: ReadonlySet<string>,
  scope: ObservationScope = 'all', visibility: EdgeVisibilityOptions = {}, options: ProjectGranularityOptions = {}): GranularityProjection {
  const { rootId, parents } = index;
  const groupIds = new Set<string>(), nodeIds = new Set<string>(), collapsedGroupIds = new Set<string>();
  const edges: GraphEdge[] = [], relations: SubgraphRelation[] = [];
  const expansion = new Map<string,boolean>();
  const expanded=(id:string)=>groupExpanded(index,state,id,expansion);
  function show(id: string) {
    if (index.nodeIds.has(id)) nodeIds.add(id);
    let group = index.groupIds.has(id) ? id : parents.get(id);
    while (group && !groupIds.has(group)) { groupIds.add(group); group = parents.get(group); }
  }
  function edgeIsEnabled(edge: GraphEdge) {
    const kind = index.edgeScopes.get(edge.edgeId)!;
    if (!isEdgeScopeVisible(kind,edge.edgeId,visibility)) return false;
    if (kind === 'internal' && lookup(state.groups,parents.get(edge.sourceNodeId)!)?.internalEdges === false) return false;
    const relationId = index.relationOfEdge.get(edge.edgeId);
    return !relationId || relationSettings(state,relationId).mode !== 'hidden';
  }
  const localScopes = new Map<string,Set<string>>();
  for (const [group,config] of Object.entries(state.groups)) {
    const seed = config.focusNodeId;
    if (!seed || !index.nodeIds.has(seed)) continue;
    const allowed = new Set([seed]);
    for (const edge of index.incidentEdges.get(seed) ?? []) {
      if (edge.membershipFor || !edgeIsEnabled(edge)) continue;
      allowed.add(edge.sourceNodeId); allowed.add(edge.targetNodeId);
    }
    localScopes.set(group,allowed);
  }
  const inLocalScope = (id: string) => localScopes.get(parents.get(id)!)?.has(id) !== false;
  const openedForScope = new Set<string>();
  function openPath(group: string | undefined) {
    while (group && !openedForScope.has(group)) {
      openedForScope.add(group);
      group = parents.get(group);
    }
  }
  function expandSubtreeInto(groupId: string, targetSet: Set<string>) {
    const stack = [groupId];
    while (stack.length) {
      const id = stack.pop()!;
      if (targetSet.has(id)) continue;
      targetSet.add(id);
      if (index.groupIds.has(id)) {
        show(id);
        openPath(id);
        for (const child of index.children.get(id) ?? []) stack.push(child);
      } else if (index.nodeIds.has(id) && inLocalScope(id)) {
        show(id);
        openPath(parents.get(id));
      }
    }
  }

  // 1) STRICT SELECTED CLOSURE (M4):
  // Render strictly selected nodes, selected subgraphs (+ their full subtrees), and edges whose
  // BOTH endpoints are inside this selected semantic set (or explicitly selected edges + their ends).
  if (scope === 'selected') {
    const selectedObjects = new Set<string>();
    const explicitEdges = new Set<string>();
    for (const id of selection) {
      if (index.nodeIds.has(id)) {
        if (inLocalScope(id)) {
          selectedObjects.add(id);
          show(id);
          openPath(parents.get(id));
        }
      } else if (index.groupIds.has(id)) {
        expandSubtreeInto(id, selectedObjects);
      } else {
        const edge = index.edgesById.get(id);
        if (edge && !edge.membershipFor && edgeIsEnabled(edge)) {
          explicitEdges.add(id);
          for (const end of [edge.sourceNodeId, edge.targetNodeId]) {
            if (index.nodeIds.has(end) && inLocalScope(end)) {
              selectedObjects.add(end);
              show(end);
              openPath(parents.get(end));
            } else if (index.groupIds.has(end)) {
              selectedObjects.add(end);
              show(end);
              openPath(parents.get(end));
            }
          }
          continue;
        }
        const rel = index.relations.get(id);
        if (rel && relationSettings(state, id).mode !== 'hidden') {
          for (const memberId of rel.memberEdgeIds) {
            const member = index.edgesById.get(memberId);
            if (!member || member.membershipFor || !edgeIsEnabled(member)) continue;
            explicitEdges.add(memberId);
            for (const end of [member.sourceNodeId, member.targetNodeId]) {
              if (index.nodeIds.has(end) && inLocalScope(end)) {
                selectedObjects.add(end);
                show(end);
                openPath(parents.get(end));
              }
            }
          }
        }
      }
    }
    groupIds.add(rootId);
    for (const edge of index.edgesById.values()) {
      if (edge.membershipFor || !edgeIsEnabled(edge)) continue;
      const { sourceNodeId: a, targetNodeId: b, edgeId } = edge;
      const outside = index.edgeScopes.get(edgeId) === 'outside';
      const included = explicitEdges.has(edgeId)
        || (outside
          ? (selectedObjects.has(a) || selectedObjects.has(b))
          : (selectedObjects.has(a) && selectedObjects.has(b)));
      if (!included) continue;
      edges.push(edge);
    }
    // Selected scope temporarily expands selected groups/ancestors and never aggregates internal edges.
    for (const id of groupIds) if (!openedForScope.has(id) && !expanded(id)) collapsedGroupIds.add(id);
    return { nodeIds, groupIds, collapsedGroupIds, edges, relations };
  }

  // 2) UNIFIED NEIGHBORS CORE + 1-HOP + SHARED PAGINATION (M3 / M5 / #7 / #10):
  // Neighbors mode strictly focuses on nodes & original edges (subgraphs use Selected scope).
  // When `options.subsetSelection` is present (Neighbors overlaid inside Selected scope),
  // 1-hop exploration stays strictly inside the Selected semantic closure.
  if (scope === 'neighbors') {
    const subsetClosure = options.subsetSelection
      ? computeSelectedClosure(index, state, options.subsetSelection, visibility)
      : undefined;
    const allowedEntity = (id: string) => !subsetClosure || subsetClosure.entities.has(id);
    const allowedEdge = (edge: GraphEdge) => {
      if (!subsetClosure) return true;
      if (subsetClosure.explicitEdges.has(edge.edgeId)) return true;
      return subsetClosure.entities.has(edge.sourceNodeId) && subsetClosure.entities.has(edge.targetNodeId);
    };

    const core = new Set<string>();
    const explicitEdges = new Set<string>();
    for (const id of selection) {
      if (index.nodeIds.has(id)) {
        if (inLocalScope(id) && allowedEntity(id)) {
          core.add(id);
          show(id);
          openPath(parents.get(id));
        }
      } else {
        const edge = index.edgesById.get(id);
        if (edge && !edge.membershipFor && edgeIsEnabled(edge) && allowedEdge(edge)) {
          explicitEdges.add(id);
          for (const end of [edge.sourceNodeId, edge.targetNodeId]) {
            if (index.nodeIds.has(end) && inLocalScope(end) && allowedEntity(end)) {
              core.add(end);
              show(end);
              openPath(parents.get(end));
            }
          }
        }
      }
    }

    // Collect 1-hop external neighbors touching any node in `core`, counting connections to core.
    const externalScores = new Map<string, number>();
    for (const id of core) {
      for (const edge of index.incidentEdges.get(id) ?? []) {
        if (edge.membershipFor || !edgeIsEnabled(edge) || !allowedEdge(edge)) continue;
        const { sourceNodeId: a, targetNodeId: b } = edge;
        const outside = index.edgeScopes.get(edge.edgeId) === 'outside';
        if (outside) {
          explicitEdges.add(edge.edgeId);
          continue;
        }
        if (!inLocalScope(a) || !inLocalScope(b)) continue;
        const other = a === id ? b : b === id ? a : undefined;
        if (!other || core.has(other) || !allowedEntity(other)) continue;
        if (index.nodeIds.has(other)) {
          externalScores.set(other, (externalScores.get(other) ?? 0) + 1);
        }
      }
    }

    const totalExternalNeighbors = externalScores.size;
    const limit = options.neighborLimit;
    let keptExternals: Iterable<string> = externalScores.keys();
    let hiddenExternalNeighbors = 0;
    if (limit !== undefined && Number.isFinite(limit) && totalExternalNeighbors > limit) {
      const sorted = [...externalScores.entries()].sort((a, b) =>
        b[1] - a[1]
        || (index.incidentEdges.get(b[0])?.length ?? 0) - (index.incidentEdges.get(a[0])?.length ?? 0)
        || a[0].localeCompare(b[0]));
      keptExternals = sorted.slice(0, Math.max(0, limit)).map(([id]) => id);
      hiddenExternalNeighbors = totalExternalNeighbors - Math.max(0, limit);
    }

    const visibleEntities = new Set<string>(core);
    for (const extId of keptExternals) {
      visibleEntities.add(extId);
      show(extId);
      openPath(parents.get(extId));
    }
    groupIds.add(rootId);

    // Include all enabled original edges between kept visible entities (preserving core↔core,
    // core↔neighbor, and existing neighbor↔neighbor links without introducing 2nd-hop nodes).
    for (const edge of index.edgesById.values()) {
      if (edge.membershipFor || !edgeIsEnabled(edge) || !allowedEdge(edge)) continue;
      const { sourceNodeId: a, targetNodeId: b, edgeId } = edge;
      const outside = index.edgeScopes.get(edgeId) === 'outside';
      if (outside) {
        if (explicitEdges.has(edgeId) || core.has(a) || core.has(b)) edges.push(edge);
        continue;
      }
      if (!inLocalScope(a) || !inLocalScope(b)) continue;
      if (explicitEdges.has(edgeId) || (visibleEntities.has(a) && visibleEntities.has(b))) {
        edges.push(edge);
      }
    }

    for (const id of groupIds) if (!openedForScope.has(id) && !expanded(id)) collapsedGroupIds.add(id);
    return {
      nodeIds,
      groupIds,
      collapsedGroupIds,
      edges,
      relations,
      totalExternalNeighbors: totalExternalNeighbors || undefined,
      hiddenExternalNeighbors: hiddenExternalNeighbors || undefined,
    };
  }

  // 3) FULL GRAPH SCOPE (`all`):
  for (const id of index.groupIds) groupIds.add(id);
  for (const id of index.nodeIds) if (expanded(parents.get(id)!) && inLocalScope(id)) nodeIds.add(id);
  groupIds.add(rootId);
  const ordinaryNodes = new Set(nodeIds);
  const ordinaryEndpointVisible = (id: string) => index.groupIds.has(id) || ordinaryNodes.has(id);
  const partial = new Map<string,Set<string>>(), residual = new Map<string,string[]>();
  for (const edge of index.edgesById.values()) {
    const { sourceNodeId: a, targetNodeId: b, edgeId } = edge;
    if (!edgeIsEnabled(edge) || !inLocalScope(a) || !inLocalScope(b)) continue;
    const relationId = index.relationOfEdge.get(edgeId);
    if (relationId) {
      const settings = relationSettings(state, relationId);
      if (settings.mode === 'partial' && !partial.has(relationId)) partial.set(relationId, new Set(settings.memberIds));
      if (settings.mode === 'aggregate' || (settings.mode === 'partial' && !partial.get(relationId)!.has(edgeId))) {
        const list = residual.get(relationId);
        if (list) list.push(edgeId); else residual.set(relationId, [edgeId]);
        continue;
      }
    } else {
      const outside = index.edgeScopes.get(edgeId) === 'outside';
      if (outside ? !(ordinaryEndpointVisible(a) || ordinaryEndpointVisible(b)) : !(ordinaryEndpointVisible(a) && ordinaryEndpointVisible(b))) continue;
    }
    edges.push(edge); show(a); show(b);
  }
  for (const [id, members] of residual) {
    const original = index.relations.get(id)!;
    relations.push(members.length === original.relationCount ? original : { ...original, memberEdgeIds: members, relationCount: members.length });
    show(original.sourceSubgraphId); show(original.targetSubgraphId);
  }
  for (const id of groupIds) if (!openedForScope.has(id) && !expanded(id)) collapsedGroupIds.add(id);
  return { nodeIds, groupIds, collapsedGroupIds, edges, relations };
}
