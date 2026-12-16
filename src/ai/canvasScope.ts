import type { GraphState } from '@/v3/types';
import { getCanvasMembership, isEdgeVisibleOnCanvas } from '@/v3/hierarchyIndex';

export function canvasMemberIds(graph: GraphState, canvasId: string): Set<string> {
  const canvas = graph.canvases.find(value => value.canvasId === canvasId);
  if (!canvas) return new Set();
  const membership = getCanvasMembership(graph, canvas);
  const members = new Set(membership.members);
  for (const edge of graph.edges) if (isEdgeVisibleOnCanvas(graph, membership, edge)) members.add(edge.edgeId);
  return members;
}
