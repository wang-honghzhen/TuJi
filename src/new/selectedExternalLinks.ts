import { isEdgeScopeVisible, type EdgeVisibilityOptions } from '../v3/layout';
import { relationSettings, type CanvasGranularity, type GranularityIndex, type GranularityProjection } from './canvasGranularity';

export interface ExternalExpansionItem {
  targetId: string;
  targetName: string;
  targetKind: 'node' | 'subgraph';
  targetSubgraphPath?: string;
  accentColor: string;
  edgeIds: string[];
  edgeLabel?: string;
  directed: boolean;
  outgoing: boolean;
}

export interface ExternalExpansionGroup {
  anchorId: string;
  items: ExternalExpansionItem[];
}

/**
 * In strict `selected` scope, compute hidden edges extending out of the currently visible
 * selected set, grouped by visible anchor node/group and deduplicated by external target.
 */
export function computeSelectedExternalLinks(
  index: GranularityIndex,
  scene: GranularityProjection,
  granularity: CanvasGranularity,
  visibility: EdgeVisibilityOptions,
  nameOf: (id: string) => string,
  colorOf: (id: string) => string,
): ExternalExpansionGroup[] {
  const visibleNodes = scene.nodeIds;
  const visibleCollapsed = scene.collapsedGroupIds;
  if (!visibleNodes.size && !visibleCollapsed.size) return [];

  const pathCache = new Map<string, string>();
  const subgraphPathOf = (id: string, anchorId: string): string | undefined => {
    const owner = index.nodeIds.has(id) ? index.parents.get(id) : index.parents.get(id);
    if (!owner || owner === index.rootId) return undefined;
    const anchorOwner = index.nodeIds.has(anchorId) ? index.parents.get(anchorId) : anchorId;
    if (owner === anchorOwner) return undefined;
    const cached = pathCache.get(owner);
    if (cached !== undefined) return cached || undefined;
    const parts: string[] = [];
    let cur: string | undefined = owner;
    while (cur && cur !== index.rootId) {
      const full = nameOf(cur);
      const short = full.split(/[｜|]/)[0]?.trim() || full;
      parts.unshift(short.length > 12 ? short.slice(0, 11) + '…' : short);
      cur = index.parents.get(cur);
    }
    const label = parts.slice(-2).join(' / ');
    pathCache.set(owner, label);
    return label || undefined;
  };

  const edgeEnabled = (edgeId: string): boolean => {
    const edge = index.edgesById.get(edgeId);
    if (!edge || edge.removed || edge.membershipFor) return false;
    const kind = index.edgeScopes.get(edgeId);
    if (!kind || kind === 'outside' || !isEdgeScopeVisible(kind, edgeId, visibility)) return false;
    if (kind === 'internal') {
      const owner = index.parents.get(edge.sourceNodeId);
      if (owner && granularity.groups[owner]?.internalEdges === false) return false;
    }
    const relId = index.relationOfEdge.get(edgeId);
    if (relId && relationSettings(granularity, relId).mode === 'hidden') return false;
    return true;
  };

  const isEndpointVisible = (id: string) => visibleNodes.has(id) || visibleCollapsed.has(id);
  const byAnchor = new Map<string, Map<string, ExternalExpansionItem>>();

  const addLink = (anchorId: string, targetId: string, edgeId: string, label: string | undefined, directed: boolean, outgoing: boolean) => {
    let targets = byAnchor.get(anchorId);
    if (!targets) {
      targets = new Map();
      byAnchor.set(anchorId, targets);
    }
    const existing = targets.get(targetId);
    if (existing) {
      if (!existing.edgeIds.includes(edgeId)) existing.edgeIds.push(edgeId);
      if (!existing.edgeLabel && label) existing.edgeLabel = label;
      return;
    }
    targets.set(targetId, {
      targetId,
      targetName: nameOf(targetId),
      targetKind: index.nodeIds.has(targetId) ? 'node' : 'subgraph',
      targetSubgraphPath: subgraphPathOf(targetId, anchorId),
      accentColor: colorOf(targetId),
      edgeIds: [edgeId],
      edgeLabel: label,
      directed,
      outgoing,
    });
  };

  for (const anchorId of visibleNodes) {
    for (const edge of index.incidentEdges.get(anchorId) ?? []) {
      if (!edgeEnabled(edge.edgeId)) continue;
      const outgoing = edge.sourceNodeId === anchorId;
      const other = outgoing ? edge.targetNodeId : edge.sourceNodeId;
      if (other === anchorId || isEndpointVisible(other)) continue;
      if (!index.nodeIds.has(other) && !index.groupIds.has(other)) continue;
      addLink(anchorId, other, edge.edgeId, edge.edgeContent?.trim() || undefined, edge.directed, outgoing);
    }
  }

  const result: ExternalExpansionGroup[] = [];
  for (const [anchorId, targets] of byAnchor) {
    if (!targets.size) continue;
    const items = [...targets.values()].sort((a, b) =>
      b.edgeIds.length - a.edgeIds.length || a.targetName.localeCompare(b.targetName, 'zh-Hans-CN'));
    result.push({ anchorId, items });
  }
  return result;
}
