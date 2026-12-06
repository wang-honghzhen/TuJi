import type { Point, Rect } from '../v3/types';
import type { GranularityIndex, GranularityProjection, ObservationScope } from './canvasGranularity';
import type { SpatialLine, SpatialMode, SpatialWorld } from './granularSpatialGeometry';
import { platformCorners } from './projectSpatialInk';
import type { WorldPoint } from './spatialGeometry/layout.mjs';

export interface CrossSubgraphClusterPlan {
  kind: 'cluster';
  groupId: string;
  name: string;
  memberNodeIds: string[];
  /** Layered mode: 8-vertex chamfered world polygon sitting on the deck plane. */
  chamferCorners?: WorldPoint[];
  /** Sphere mode: localized 3D enclosing sphere center & world radius. */
  sphereCenter?: WorldPoint;
  sphereRadius?: number;
}

export interface CrossSubgraphSingletonPlan {
  kind: 'singleton';
  groupId: string;
  name: string;
  nodeId: string;
}

export interface PreparedCrossSubgraphCues {
  clusters: CrossSubgraphClusterPlan[];
  singletons: CrossSubgraphSingletonPlan[];
  clusterByGroup: Map<string, CrossSubgraphClusterPlan>;
  singletonByGroup: Map<string, CrossSubgraphSingletonPlan>;
  singletonByNode: Map<string, CrossSubgraphSingletonPlan>;
  /** Full subgraphs already mounted via visibleGroupIds that also participate in a cross-subgraph edge. */
  mountedCrossedGroups: Set<string>;
}

export interface ProjectedClusterCue {
  groupId: string;
  name: string;
  shortName: string;
  memberCount: number;
  memberNodeIds: string[];
  color: string;
  mode: SpatialMode;
  /** Layered mode projected 8-vertex chamfered polygon. */
  polygon?: Point[];
  /** Layered mode 4 short solid corner bevel segments: [from, to]. */
  cornerBevels?: Array<[Point, Point]>;
  /** Sphere mode projected center & screen radius. */
  center?: Point;
  screenRadius?: number;
  equatorRy?: number;
  orbitalArcs?: string[];
  /** Preferred badge anchor point and measured pill box dimensions. */
  badgeAnchor: Point;
  badgeWidth: number;
  badgeHeight: number;
  occluded: boolean;
  active: boolean;
  dimmed: boolean;
}

export interface ProjectedSingletonCue {
  groupId: string;
  nodeId: string;
  name: string;
  shortName: string;
  color: string;
  center: Point;
  radius: number;
  /** Main curved boundary bracket arc path (or null when fullRing is true). */
  arcPath: string | null;
  /** Secondary whisper outer arc for subtle architectural depth. */
  outerArcPath: string | null;
  /** When cross-edges arrive from opposite directions (>260 deg), use a clean dashed full halo. */
  fullRing: boolean;
  occluded: boolean;
  active: boolean;
  dimmed: boolean;
}

export interface ProjectedCrossingSocket {
  key: string;
  edgeId: string;
  groupId: string;
  side: 'source' | 'target' | 'mid';
  at: Point;
  color: string;
  secondaryColor?: string;
  radius: number;
  active: boolean;
  dimmed: boolean;
  occluded: boolean;
}

export interface ProjectedCrossSubgraphCues {
  clusters: ProjectedClusterCue[];
  singletons: ProjectedSingletonCue[];
  singletonByNode: Map<string, ProjectedSingletonCue>;
  sockets: ProjectedCrossingSocket[];
}

export interface CrossCueLineInput {
  id: string;
  kind: SpatialLine['kind'];
  screen: Point[];
  crossSubgraph?: SpatialLine['crossSubgraph'];
  highlighted: boolean;
  dimmed: boolean;
  arrowOccluded: boolean;
  runs: Array<{ alpha: number; occluded?: boolean }>;
}

export interface CrossCueNodeInput {
  id: string;
  at: Point & { depth?: number };
  occluded: boolean;
  dimmed: boolean;
}

export interface ProjectCrossCueOptions {
  activeGroupIds: ReadonlySet<string>;
  activeEdgeIds: ReadonlySet<string>;
  selectedNodeIds: ReadonlySet<string>;
  neighborhoodFocus?: string | null;
  fallbackColor: string;
}

const TAU = Math.PI * 2;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function shortSubgraphCaption(name: string, maxChars = 14): string {
  return name.length > maxChars ? `${name.slice(0, maxChars - 1)}…` : name;
}

/** Estimate compact pill text width accurately for mixed CJK + ASCII captions. */
export function estimateCaptionWidth(text: string, fontSize = 10.5): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide = code > 0x2e7f;
    width += wide ? fontSize * 1.02 : fontSize * 0.62;
  }
  return Math.ceil(width);
}

/** Build an SVG circular arc path from startAngle to endAngle (radians, screen coords). */
export function svgArcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const span = endAngle - startAngle;
  if (Math.abs(span) < 1e-4) return '';
  const x0 = cx + Math.cos(startAngle) * r;
  const y0 = cy + Math.sin(startAngle) * r;
  const x1 = cx + Math.cos(endAngle) * r;
  const y1 = cy + Math.sin(endAngle) * r;
  const largeArc = Math.abs(span) > Math.PI ? 1 : 0;
  const sweep = span >= 0 ? 1 : 0;
  return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r.toFixed(2)},${r.toFixed(2)} 0 ${largeArc} ${sweep} ${x1.toFixed(2)},${y1.toFixed(2)}`;
}

/** Segment-segment intersection returning parameter t in [0, 1] along (a -> b). */
function segmentSegmentT(a: Point, b: Point, c: Point, d: Point): number | null {
  const rx = b.x - a.x, ry = b.y - a.y;
  const sx = d.x - c.x, sy = d.y - c.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-8) return null;
  const qpx = c.x - a.x, qpy = c.y - a.y;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
    return clamp(t, 0, 1);
  }
  return null;
}

/** Segment-circle intersections returning sorted parameters t in [0, 1] along (a -> b). */
function segmentCircleTs(a: Point, b: Point, center: Point, radius: number): number[] {
  const dx = b.x - a.x, dy = b.y - a.y;
  const fx = a.x - center.x, fy = a.y - center.y;
  const A = dx * dx + dy * dy;
  if (A < 1e-8) return [];
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - radius * radius;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const sqrt = Math.sqrt(Math.max(0, disc));
  const out: number[] = [];
  for (const t of [(-B - sqrt) / (2 * A), (-B + sqrt) / (2 * A)]) {
    if (t >= -1e-6 && t <= 1 + 1e-6) out.push(clamp(t, 0, 1));
  }
  out.sort((x, y) => x - y);
  return out;
}

/** Walk a polyline outward from either its start ('fromStart') or end ('fromEnd')
 *  and return the first intersection point with a closed 2D polygon. */
export function intersectPolylineWithPolygon(
  polyline: readonly Point[],
  polygon: readonly Point[],
  direction: 'fromStart' | 'fromEnd',
): Point | null {
  if (polyline.length < 2 || polygon.length < 3) return null;
  const segCount = polyline.length - 1;
  for (let step = 0; step < segCount; step++) {
    const a = direction === 'fromStart' ? polyline[step] : polyline[segCount - step];
    const b = direction === 'fromStart' ? polyline[step + 1] : polyline[segCount - step - 1];
    let bestT = Infinity;
    for (let j = 0; j < polygon.length; j++) {
      const c = polygon[j], d = polygon[(j + 1) % polygon.length];
      const t = segmentSegmentT(a, b, c, d);
      if (t !== null && t < bestT) bestT = t;
    }
    if (bestT < Infinity) {
      return { x: a.x + (b.x - a.x) * bestT, y: a.y + (b.y - a.y) * bestT };
    }
  }
  return null;
}

/** Walk a polyline outward from either its start or end and return the first
 *  intersection point with a circle of given center & radius. */
export function intersectPolylineWithCircle(
  polyline: readonly Point[],
  center: Point,
  radius: number,
  direction: 'fromStart' | 'fromEnd',
): Point | null {
  if (polyline.length < 2 || radius <= 1e-3) return null;
  const segCount = polyline.length - 1;
  for (let step = 0; step < segCount; step++) {
    const a = direction === 'fromStart' ? polyline[step] : polyline[segCount - step];
    const b = direction === 'fromStart' ? polyline[step + 1] : polyline[segCount - step - 1];
    const ts = segmentCircleTs(a, b, center, radius);
    if (ts.length) {
      const t = ts[0];
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
  }
  return null;
}

function samplePolylineMid(points: readonly Point[]): Point | null {
  if (points.length < 2) return null;
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  if (total < 1e-4) return null;
  const half = total * 0.5;
  let acc = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + seg >= half || i === points.length - 1) {
      const t = seg > 1e-5 ? (half - acc) / seg : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    acc += seg;
  }
  return null;
}

/** Camera-invariant preparation of Scheme C adaptive cross-subgraph cues.
 *  - Groups with >= 2 visible member nodes become localized mini-containers (chamfered deck / mini-shell).
 *  - Groups with 1 visible member node become a curved arc-bracket + micro-subtag on that node.
 *  - Groups already mounted in visibleGroupIds are tracked only for rim exit sockets (no duplicate container). */
export function prepareCrossSubgraphCues(
  world: SpatialWorld,
  index: GranularityIndex,
  scene: GranularityProjection,
  lines: readonly SpatialLine[],
  visibleGroupIds: ReadonlySet<string> | undefined,
  scope: ObservationScope | undefined,
  focusId?: string | null,
): PreparedCrossSubgraphCues | null {
  if (scope !== 'neighbors') return null;

  const hiddenCrossedGroups = new Set<string>();
  const mountedCrossedGroups = new Set<string>();
  const expandedNebulaFocus = world.nebula && focusId && index.groupIds.has(focusId) && !scene.collapsedGroupIds.has(focusId);
  const insideFocus = (id: string) => {
    if (!expandedNebulaFocus) return false;
    for (let at: string | undefined = id; at; at = index.parents.get(at)) if (at === focusId) return true;
    return false;
  };

  for (const line of lines) {
    if (line.kind !== 'edge' || !line.crossSubgraph) continue;
    for (const groupId of [line.crossSubgraph.sourceGroupId, line.crossSubgraph.targetGroupId]) {
      if (!groupId || groupId === index.rootId || !world.groups.has(groupId)) continue;
      if (visibleGroupIds?.has(groupId)) mountedCrossedGroups.add(groupId);
      else if (!insideFocus(groupId)) hiddenCrossedGroups.add(groupId);
    }
  }

  if (!hiddenCrossedGroups.size && !mountedCrossedGroups.size) return null;

  // Gather ALL visible nodes owned by each hidden crossed subgraph so clusters
  // encompass every visible neighbor belonging to that subgraph.
  const membersByGroup = new Map<string, string[]>();
  for (const groupId of hiddenCrossedGroups) membersByGroup.set(groupId, []);
  for (const nodeId of scene.nodeIds) {
    const owner = world.nodes.get(nodeId)?.owner;
    if (owner && hiddenCrossedGroups.has(owner)) {
      membersByGroup.get(owner)!.push(nodeId);
    }
  }

  const clusters: CrossSubgraphClusterPlan[] = [];
  const singletons: CrossSubgraphSingletonPlan[] = [];
  const clusterByGroup = new Map<string, CrossSubgraphClusterPlan>();
  const singletonByGroup = new Map<string, CrossSubgraphSingletonPlan>();
  const singletonByNode = new Map<string, CrossSubgraphSingletonPlan>();

  const spacing = world.shape.spacing || 120;
  const layered = world.shape.groups[0]?.shape === 'plane';

  for (const [groupId, memberNodeIds] of membersByGroup) {
    if (!memberNodeIds.length) continue;
    const group = world.groups.get(groupId);
    if (!group) continue;

    if (memberNodeIds.length === 1) {
      const plan: CrossSubgraphSingletonPlan = {
        kind: 'singleton',
        groupId,
        name: group.name,
        nodeId: memberNodeIds[0],
      };
      singletons.push(plan);
      singletonByGroup.set(groupId, plan);
      singletonByNode.set(plan.nodeId, plan);
      continue;
    }

    const pts = memberNodeIds
      .map(id => world.nodes.get(id)?.p)
      .filter((p): p is WorldPoint => Boolean(p));
    if (!pts.length) continue;

    if (layered) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, sumZ = 0;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
        sumZ += p.z;
      }
      const z = sumZ / pts.length;
      const pad = clamp(spacing * 0.24, 24, 46);
      const gMinX = group.center.x - group.halfWidth;
      const gMaxX = group.center.x + group.halfWidth;
      const gMinY = group.center.y - group.halfHeight;
      const gMaxY = group.center.y + group.halfHeight;
      const x0 = Math.min(minX - 12, Math.max(gMinX, minX - pad));
      const x1 = Math.max(maxX + 12, Math.min(gMaxX, maxX + pad));
      const y0 = Math.min(minY - 12, Math.max(gMinY, minY - pad));
      const y1 = Math.max(maxY + 12, Math.min(gMaxY, maxY + pad));
      const bevel = Math.min(18, Math.min(x1 - x0, y1 - y0) * 0.22);
      const chamferCorners: WorldPoint[] = [
        { x: x0 + bevel, y: y0, z },
        { x: x1 - bevel, y: y0, z },
        { x: x1, y: y0 + bevel, z },
        { x: x1, y: y1 - bevel, z },
        { x: x1 - bevel, y: y1, z },
        { x: x0 + bevel, y: y1, z },
        { x: x0, y: y1 - bevel, z },
        { x: x0, y: y0 + bevel, z },
      ];
      const plan: CrossSubgraphClusterPlan = {
        kind: 'cluster',
        groupId,
        name: group.name,
        memberNodeIds,
        chamferCorners,
      };
      clusters.push(plan);
      clusterByGroup.set(groupId, plan);
    } else {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      const sphereCenter: WorldPoint = {
        x: (minX + maxX) / 2,
        y: (minY + maxY) / 2,
        z: (minZ + maxZ) / 2,
      };
      let maxDist = 0;
      for (const p of pts) {
        const d = Math.hypot(p.x - sphereCenter.x, p.y - sphereCenter.y, p.z - sphereCenter.z);
        if (d > maxDist) maxDist = d;
      }
      const pad = clamp(spacing * 0.22, 16, 36);
      const sphereRadius = Math.max(maxDist + 10, Math.min(group.radius * 0.98, Math.max(maxDist + pad, spacing * 0.18)));
      const plan: CrossSubgraphClusterPlan = {
        kind: 'cluster',
        groupId,
        name: group.name,
        memberNodeIds,
        sphereCenter,
        sphereRadius,
      };
      clusters.push(plan);
      clusterByGroup.set(groupId, plan);
    }
  }

  return {
    clusters,
    singletons,
    clusterByGroup,
    singletonByGroup,
    singletonByNode,
    mountedCrossedGroups,
  };
}

/** Per-frame screen projection of Scheme C clusters, singleton arc-brackets, and exact crossing sockets. */
export function projectCrossSubgraphCues(
  prepared: PreparedCrossSubgraphCues | null,
  world: SpatialWorld,
  mode: SpatialMode,
  project: (p: WorldPoint) => Point & { depth: number },
  zoom: number,
  pitch: number,
  lines: readonly CrossCueLineInput[],
  nodeById: ReadonlyMap<string, CrossCueNodeInput>,
  groupPaint: ReadonlyMap<string, string>,
  options: ProjectCrossCueOptions,
): ProjectedCrossSubgraphCues | null {
  if (!prepared) return null;

  const clusters: ProjectedClusterCue[] = [];
  const clusterGeomByGroup = new Map<string, ProjectedClusterCue>();

  for (const plan of prepared.clusters) {
    const color = groupPaint.get(plan.groupId) ?? options.fallbackColor;
    const memberNodes = plan.memberNodeIds
      .map(id => nodeById.get(id))
      .filter((n): n is CrossCueNodeInput => Boolean(n));
    if (!memberNodes.length) continue;

    const occluded = memberNodes.every(n => n.occluded);
    const dimmed = memberNodes.every(n => n.dimmed) && !options.activeGroupIds.has(plan.groupId);
    const active = options.activeGroupIds.has(plan.groupId);
    const shortName = shortSubgraphCaption(plan.name, 14);
    const badgeWidth = estimateCaptionWidth(shortName, 10.5) + 22;
    const badgeHeight = 19;

    if (mode === 'layered' && plan.chamferCorners) {
      const polygon = plan.chamferCorners.map(project);
      // Vertices (1->2), (3->4), (5->6), (7->0) are the 4 crisp corner bevels.
      const cornerBevels: Array<[Point, Point]> = [
        [polygon[1], polygon[2]],
        [polygon[3], polygon[4]],
        [polygon[5], polygon[6]],
        [polygon[7], polygon[0]],
      ];
      // Place badge near the highest projected corner for natural blueprint reading.
      const tip = polygon.reduce((best, p) => (p.y < best.y - 0.5 || (Math.abs(p.y - best.y) <= 0.5 && p.x < best.x) ? p : best));
      const cue: ProjectedClusterCue = {
        groupId: plan.groupId,
        name: plan.name,
        shortName,
        memberCount: plan.memberNodeIds.length,
        memberNodeIds: plan.memberNodeIds,
        color,
        mode,
        polygon,
        cornerBevels,
        badgeAnchor: { x: tip.x, y: tip.y - 13 },
        badgeWidth,
        badgeHeight,
        occluded,
        active,
        dimmed,
      };
      clusters.push(cue);
      clusterGeomByGroup.set(plan.groupId, cue);
    } else if (plan.sphereCenter && plan.sphereRadius) {
      const center = project(plan.sphereCenter);
      const screenRadius = Math.max(18, plan.sphereRadius * zoom);
      const equatorRy = Math.max(2, screenRadius * Math.abs(Math.sin(pitch)));
      const orbitalArcs = [
        svgArcPath(center.x, center.y, screenRadius, -0.96, -0.34),
        svgArcPath(center.x, center.y, screenRadius, 2.18, 2.80),
      ];
      const cue: ProjectedClusterCue = {
        groupId: plan.groupId,
        name: plan.name,
        shortName,
        memberCount: plan.memberNodeIds.length,
        memberNodeIds: plan.memberNodeIds,
        color,
        mode,
        center,
        screenRadius,
        equatorRy,
        orbitalArcs,
        badgeAnchor: { x: center.x, y: center.y - screenRadius - 12 },
        badgeWidth,
        badgeHeight,
        occluded,
        active,
        dimmed,
      };
      clusters.push(cue);
      clusterGeomByGroup.set(plan.groupId, cue);
    }
  }

  // Pre-project mounted full group boundaries (only for mounted groups that have cross-subgraph edges)
  // so exit/entry sockets sit cleanly on their rim too.
  const mountedPolygons = new Map<string, Point[]>();
  const mountedCircles = new Map<string, { center: Point; radius: number }>();
  for (const groupId of prepared.mountedCrossedGroups) {
    const g = world.groups.get(groupId);
    if (!g) continue;
    if (mode === 'layered' && g.shape === 'plane') {
      mountedPolygons.set(groupId, platformCorners(g).map(project));
    } else if (g.shape === 'sphere') {
      mountedCircles.set(groupId, { center: project(g.center), radius: g.radius * zoom });
    }
  }

  // Singleton arc radius per node (clears selected-ring r=8.5 and neighbor-focus-ring r=11.5 cleanly).
  const singletonRadius = (nodeId: string) =>
    options.neighborhoodFocus === nodeId ? 15.5
      : options.selectedNodeIds.has(nodeId) ? 12.8
        : 10.6;

  // Collect exact incoming angles for each singleton node & exact sockets for every cross-subgraph edge.
  const singletonAngles = new Map<string, number[]>();
  const sockets: ProjectedCrossingSocket[] = [];

  for (const line of lines) {
    if (line.kind !== 'edge' || !line.crossSubgraph || line.screen.length < 2) continue;
    const { sourceGroupId, targetGroupId } = line.crossSubgraph;
    const edgeActive = options.activeEdgeIds.has(line.id) || line.highlighted;
    const edgeDimmed = line.dimmed && !edgeActive;
    const edgeOccluded = line.arrowOccluded || (line.runs.length > 0 && line.runs.every(r => r.occluded));
    let placedForEdge = 0;

    const placeForEnd = (groupId: string, side: 'source' | 'target') => {
      const dir = side === 'source' ? 'fromStart' : 'fromEnd';
      const color = groupPaint.get(groupId) ?? options.fallbackColor;
      const active = edgeActive || options.activeGroupIds.has(groupId);

      // 1) Hidden multi-node cluster mini-container
      const cluster = clusterGeomByGroup.get(groupId);
      if (cluster) {
        const hit = cluster.polygon
          ? intersectPolylineWithPolygon(line.screen, cluster.polygon, dir)
          : cluster.center && cluster.screenRadius
            ? intersectPolylineWithCircle(line.screen, cluster.center, cluster.screenRadius, dir)
            : null;
        if (hit) {
          sockets.push({
            key: `${line.id}:${side}:${groupId}`,
            edgeId: line.id,
            groupId,
            side,
            at: hit,
            color,
            radius: active ? 3.5 : 3.0,
            active,
            dimmed: edgeDimmed && !active,
            occluded: edgeOccluded || cluster.occluded,
          });
          placedForEdge++;
        }
        return;
      }

      // 2) Hidden singleton subgraph arc-bracket
      const singleton = prepared.singletonByGroup.get(groupId);
      if (singleton) {
        const node = nodeById.get(singleton.nodeId);
        if (!node) return;
        const rArc = singletonRadius(singleton.nodeId);
        const hit = intersectPolylineWithCircle(line.screen, node.at, rArc, dir);
        let at = hit;
        let angle: number | null = null;
        if (hit) {
          angle = Math.atan2(hit.y - node.at.y, hit.x - node.at.x);
        } else {
          // Very short edge (< rArc on screen): point arc toward the opposite endpoint.
          const other = side === 'source' ? line.screen[line.screen.length - 1] : line.screen[0];
          const dx = other.x - node.at.x, dy = other.y - node.at.y;
          if (Math.hypot(dx, dy) > 1e-3) {
            angle = Math.atan2(dy, dx);
            at = { x: node.at.x + Math.cos(angle) * rArc, y: node.at.y + Math.sin(angle) * rArc };
          }
        }
        if (angle !== null) {
          let list = singletonAngles.get(singleton.nodeId);
          if (!list) singletonAngles.set(singleton.nodeId, list = []);
          list.push(angle);
        }
        if (at) {
          sockets.push({
            key: `${line.id}:${side}:${groupId}`,
            edgeId: line.id,
            groupId,
            side,
            at,
            color,
            radius: active ? 2.9 : 2.5,
            active,
            dimmed: edgeDimmed && !active,
            occluded: edgeOccluded || node.occluded,
          });
          placedForEdge++;
        }
        return;
      }

      // 3) Mounted full subgraph rim exit/entry socket
      const poly = mountedPolygons.get(groupId);
      const circ = mountedCircles.get(groupId);
      const hit = poly
        ? intersectPolylineWithPolygon(line.screen, poly, dir)
        : circ
          ? intersectPolylineWithCircle(line.screen, circ.center, circ.radius, dir)
          : null;
      if (hit) {
        sockets.push({
          key: `${line.id}:${side}:${groupId}`,
          edgeId: line.id,
          groupId,
          side,
          at: hit,
          color,
          radius: active ? 3.3 : 2.8,
          active,
          dimmed: edgeDimmed && !active,
          occluded: edgeOccluded,
        });
        placedForEdge++;
      }
    };

    placeForEnd(sourceGroupId, 'source');
    placeForEnd(targetGroupId, 'target');

    // Degenerate overlap fallback: ensure a cross-subgraph edge still shows a subtle dual-tone bead.
    if (placedForEdge === 0) {
      const mid = samplePolylineMid(line.screen);
      if (mid) {
        sockets.push({
          key: `${line.id}:mid`,
          edgeId: line.id,
          groupId: targetGroupId,
          side: 'mid',
          at: mid,
          color: groupPaint.get(targetGroupId) ?? options.fallbackColor,
          secondaryColor: groupPaint.get(sourceGroupId) ?? options.fallbackColor,
          radius: edgeActive ? 3.2 : 2.7,
          active: edgeActive,
          dimmed: edgeDimmed,
          occluded: edgeOccluded,
        });
      }
    }
  }

  // Finalize singleton curved 120° arc-brackets aligned to incoming cross-subgraph edge directions.
  const singletons: ProjectedSingletonCue[] = [];
  const singletonByNode = new Map<string, ProjectedSingletonCue>();

  for (const plan of prepared.singletons) {
    const node = nodeById.get(plan.nodeId);
    if (!node) continue;
    const color = groupPaint.get(plan.groupId) ?? options.fallbackColor;
    const rArc = singletonRadius(plan.nodeId);
    const active = options.activeGroupIds.has(plan.groupId);
    const dimmed = node.dimmed && !active;
    const angles = singletonAngles.get(plan.nodeId) ?? [];

    let arcPath: string | null = null;
    let outerArcPath: string | null = null;
    let fullRing = false;

    if (!angles.length) {
      // Fallback: balanced upper-left architectural arc if all cross edges were culled off-screen.
      arcPath = svgArcPath(node.at.x, node.at.y, rArc, -Math.PI * 0.85, -Math.PI * 0.15);
      outerArcPath = svgArcPath(node.at.x, node.at.y, rArc + 3, -Math.PI * 0.72, -Math.PI * 0.28);
    } else {
      // Exact minimal covering arc on the circle using the largest empty angular gap.
      const norm = angles.map(a => ((a % TAU) + TAU) % TAU).sort((a, b) => a - b);
      let maxGap = -1;
      let maxGapIndex = 0;
      for (let i = 0; i < norm.length; i++) {
        const next = i + 1 < norm.length ? norm[i + 1] : norm[0] + TAU;
        const gap = next - norm[i];
        if (gap > maxGap) {
          maxGap = gap;
          maxGapIndex = i;
        }
      }
      const coverStart = norm[(maxGapIndex + 1) % norm.length];
      const coverSpan = TAU - maxGap;
      const midAngle = coverStart + coverSpan / 2;
      const paddedSpan = Math.max((Math.PI * 2) / 3, coverSpan + 0.68);
      if (paddedSpan >= Math.PI * 1.18) {
        fullRing = true;
      } else {
        const startA = midAngle - paddedSpan / 2;
        const endA = midAngle + paddedSpan / 2;
        arcPath = svgArcPath(node.at.x, node.at.y, rArc, startA, endA);
        const trim = Math.min(0.32, paddedSpan * 0.22);
        outerArcPath = svgArcPath(node.at.x, node.at.y, rArc + 3, startA + trim, endA - trim);
      }
    }

    const cue: ProjectedSingletonCue = {
      groupId: plan.groupId,
      nodeId: plan.nodeId,
      name: plan.name,
      shortName: shortSubgraphCaption(plan.name, 12),
      color,
      center: node.at,
      radius: rArc,
      arcPath,
      outerArcPath,
      fullRing,
      occluded: node.occluded,
      active,
      dimmed,
    };
    singletons.push(cue);
    singletonByNode.set(plan.nodeId, cue);
  }

  return { clusters, singletons, singletonByNode, sockets };
}

/** Place a cluster badge cleanly within viewport frame while avoiding existing label reservations. */
export function placeClusterBadge(
  cue: ProjectedClusterCue,
  frame: Rect,
  reserve: (box: Rect, check: boolean) => boolean,
): Point {
  const halfW = cue.badgeWidth / 2;
  const halfH = cue.badgeHeight / 2;
  const clampPoint = (p: Point): Point => ({
    x: clamp(p.x, frame.x + halfW + 4, Math.max(frame.x + halfW + 4, frame.x + frame.width - halfW - 4)),
    y: clamp(p.y, frame.y + halfH + 4, Math.max(frame.y + halfH + 4, frame.y + frame.height - halfH - 4)),
  });

  const candidates: Point[] = [cue.badgeAnchor];
  if (cue.mode === 'sphere' && cue.center && cue.screenRadius) {
    candidates.push(
      { x: cue.center.x, y: cue.center.y + cue.screenRadius + 13 },
      { x: cue.center.x + cue.screenRadius * 0.72 + halfW * 0.4, y: cue.center.y - cue.screenRadius * 0.72 },
    );
  } else if (cue.polygon?.length) {
    const bottom = cue.polygon.reduce((best, p) => (p.y > best.y ? p : best));
    candidates.push(
      { x: bottom.x, y: bottom.y + 13 },
      { x: cue.badgeAnchor.x + halfW * 0.7, y: cue.badgeAnchor.y - 6 },
    );
  }

  for (const raw of candidates) {
    const p = clampPoint(raw);
    const box: Rect = { x: p.x - halfW - 2, y: p.y - halfH - 1, width: cue.badgeWidth + 4, height: cue.badgeHeight + 2 };
    if (reserve(box, true)) return p;
  }
  const fallback = clampPoint(cue.badgeAnchor);
  reserve({ x: fallback.x - halfW, y: fallback.y - halfH, width: cue.badgeWidth, height: cue.badgeHeight }, false);
  return fallback;
}

export const CROSS_CUE_TAU = TAU;
