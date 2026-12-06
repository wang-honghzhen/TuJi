import { projectedEdgeEndpoints, type GranularityIndex, type GranularityProjection } from '../canvasGranularity';
import type { SpatialWorld } from '../granularSpatialGeometry';
import { RectangleIndex } from '../../v3/rectangleIndex';
import type { Point, Rect } from '../../v3/types';
import type { WorldNode } from './layout.mjs';

interface Offset { dx: number; dy: number }

function nodeBounds(nodes: readonly WorldNode[], padding: number): Rect {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { p } of nodes) {
    left = Math.min(left, p.x); right = Math.max(right, p.x);
    top = Math.min(top, p.y); bottom = Math.max(bottom, p.y);
  }
  return { x: left - padding, y: top - padding, width: right - left + 2 * padding, height: bottom - top + 2 * padding };
}

export function layeredNeighborsCompact(world: SpatialWorld, index: GranularityIndex, scene: GranularityProjection,
  focus: string, mountedGroups: ReadonlySet<string>, viewportWorldSpan: number): {
  displayOffsets: ReadonlyMap<string, Offset>;
  compactedEdgeIds: ReadonlySet<string>;
} {
  const displayOffsets = new Map<string, Offset>();
  const compactedEdgeIds = new Set<string>();
  const result = { displayOffsets, compactedEdgeIds };
  const spacing = world.shape.spacing;
  const fixed = new Set([focus]);
  const edge = index.edgesById.get(focus);
  if (edge) for (const id of projectedEdgeEndpoints(scene, edge)) fixed.add(id);
  const pair = scene.relations.find(r => r.id === focus) ?? index.relations.get(focus);
  if (pair) {
    fixed.add(pair.sourceSubgraphId);
    fixed.add(pair.targetSubgraphId);
  }
  function inFixedBranch(id: string, groups: ReadonlySet<string>) {
    for (let current: string | undefined = id; current; current = index.parents.get(current)) {
      if (groups.has(current)) return true;
    }
    return false;
  }
  const visible = [...scene.nodeIds].map(id => world.nodes.get(id)).filter((node): node is WorldNode => Boolean(node));
  const focalNodes = visible.filter(node => inFixedBranch(node.id, fixed));
  const focalBoxes: Rect[] = [];
  if (focalNodes.length) focalBoxes.push(nodeBounds(focalNodes, spacing * 0.18));
  const fixedPlanes: Rect[] = [];
  for (const id of mountedGroups) {
    const group = world.groups.get(id);
    if (!group) continue;
    fixedPlanes.push(group.rect);
    if (fixed.has(id)) focalBoxes.push(group.rect);
  }
  if (!focalBoxes.length) return result;
  const x = Math.min(...focalBoxes.map(box => box.x)), y = Math.min(...focalBoxes.map(box => box.y));
  const w = Math.max(...focalBoxes.map(box => box.x + box.width)) - x;
  const h = Math.max(...focalBoxes.map(box => box.y + box.height)) - y;
  const focusCenter: Point = { x: x + w / 2, y: y + h / 2 };
  const focusBounds: Rect = { x, y, width: w, height: h };
  const baseline = Math.max(2.75 * spacing, Math.max(w, h) * 0.78 + 1.5 * spacing);
  const band = Math.max(0.01, Math.min(3.4 * spacing, 0.38 * viewportWorldSpan));
  const clearance = 0.65 * spacing;
  const byOwner = new Map<string, WorldNode[]>();
  const fixedNodes: Rect[] = [];
  for (const node of visible) {
    if (inFixedBranch(node.id, fixed) || inFixedBranch(node.owner, mountedGroups)) {
      if (!inFixedBranch(node.owner, mountedGroups)) fixedNodes.push(nodeBounds([node], spacing * 0.18));
      continue;
    }
    const list = byOwner.get(node.owner);
    if (list) list.push(node); else byOwner.set(node.owner, [node]);
  }
  const obstacles = new RectangleIndex([...fixedPlanes, focusBounds, ...fixedNodes], spacing * 2);
  const original = new RectangleIndex([], spacing * 2);
  const clusters = [...byOwner].map(([owner, nodes]) => {
    const box = nodeBounds(nodes, spacing * 0.18);
    const vx = box.x + box.width / 2 - focusCenter.x;
    const vy = box.y + box.height / 2 - focusCenter.y;
    const distance = Math.hypot(vx, vy);
    original.add(box);
    return { owner, nodes, box, vx, vy, distance };
  }).sort((a, b) => a.distance - b.distance || a.owner.localeCompare(b.owner));
  const visited = new Set<Rect>();
  for (const { nodes, box, vx, vy, distance } of clusters) {
    visited.add(box);
    let placed = box;
    const near = nodes.some(({ p }) => Math.hypot(p.x - focusCenter.x, p.y - focusCenter.y) <= baseline);
    if (!near && distance > baseline) {
      const close = baseline + band * -Math.expm1(-(distance - baseline) / band);
      const delta = (close - distance) / distance;
      for (const ratio of [1, 0.72, 0.44]) {
        const dx = vx * delta * ratio, dy = vy * delta * ratio;
        const moved = { ...box, x: box.x + dx, y: box.y + dy };
        if (obstacles.collides(moved, clearance) || original.query(moved, clearance).some(rect => !visited.has(rect))) continue;
        if (Math.hypot(dx, dy) < spacing * 0.06) break;
        for (const node of nodes) displayOffsets.set(node.id, { dx, dy });
        placed = moved;
        break;
      }
    }
    obstacles.add(placed);
  }
  for (const edge of scene.edges) {
    if (index.edgeScopes.get(edge.edgeId) !== 'cross') continue;
    const [source, target] = projectedEdgeEndpoints(scene, edge);
    const a = displayOffsets.get(source), b = displayOffsets.get(target);
    if (Math.hypot((a?.dx ?? 0) - (b?.dx ?? 0), (a?.dy ?? 0) - (b?.dy ?? 0)) >= spacing * 0.3) compactedEdgeIds.add(edge.edgeId);
  }
  return result;
}

export function offsetLayeredNeighbors(world: SpatialWorld, offsets: ReadonlyMap<string, Offset>): SpatialWorld {
  if (!offsets.size) return world;
  const nodes = world.shape.nodes.map(n => {
    const moved = offsets.get(n.id);
    return moved ? { ...n, p: { x: n.p.x + moved.dx, y: n.p.y + moved.dy, z: n.p.z } } : n;
  });
  return { ...world, displayOffsets: offsets, shape: { ...world.shape, nodes }, nodes: new Map(nodes.map(n => [n.id, n])) };
}
