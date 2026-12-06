import { projectedEdgeEndpoints, type GranularityIndex, type GranularityProjection } from '../canvasGranularity';
import type { SpatialLine, SpatialWorld } from '../granularSpatialGeometry';
import type { WorldPoint } from './layout.mjs';
import { add, cross, dot, length, mix, perpendicular, scale, subtract, unit } from './worldVectors';

interface Connection {
  line: Omit<SpatialLine, 'points'>;
  from: string;
  to: string;
}

function antipodalGuide(direction: WorldPoint, id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  const angle = (hash >>> 0) * (2 * Math.PI / 0x100000000);
  const normal = perpendicular(direction);
  return add(scale(normal, Math.cos(angle)), scale(cross(direction, normal), Math.sin(angle)));
}

function greatCircle(a: WorldPoint, b: WorldPoint, t: number) {
  const cosine = Math.max(-1, Math.min(1, dot(a, b)));
  const angle = Math.acos(cosine);
  if (angle < 1e-5) return unit(mix(a, b, t));
  const tangent = unit(subtract(b, scale(a, cosine)));
  return add(scale(a, Math.cos(t * angle)), scale(tangent, Math.sin(t * angle)));
}

function cubic(a: WorldPoint, b: WorldPoint, c: WorldPoint, d: WorldPoint, t: number) {
  const rest = 1 - t;
  return add(add(scale(a, rest ** 3), scale(b, 3 * rest ** 2 * t)), add(scale(c, 3 * rest * t ** 2), scale(d, t ** 3)));
}

export function sphereAnchor(world: SpatialWorld, id: string) {
  const surface = world.shape.surface;
  if (surface && world.groups.get(id)?.parent === null) {
    return scale(surface.patches.get(id)!.anchorDir, surface.radius);
  }
  return world.nodes.get(id)?.p ?? world.groups.get(id)?.center;
}

/** Detect a single sole wrapper container right under the canvas root (e.g. a master topic card
 *  containing all top-level chapters) so chapter-level bundling still routes through the deep core. */
function effectiveRootDepth(world: SpatialWorld, index: GranularityIndex): number {
  const rootChildren = index.children.get(index.rootId) ?? [];
  if (rootChildren.length !== 1) return 0;
  const sole = rootChildren[0];
  if (!index.groupIds.has(sole)) return 0;
  const grandChildren = index.children.get(sole) ?? [];
  return grandChildren.some(id => index.groupIds.has(id)) ? (world.groups.get(sole)?.depth ?? 1) : 0;
}

interface RoutedCurve {
  points: WorldPoint[];
  bezierSegments?: [WorldPoint, WorldPoint, WorldPoint, WorldPoint][];
  inSphereCore?: boolean;
}

function clampRadius(p: WorldPoint, minR: number, maxR: number, fallbackDir: WorldPoint): WorldPoint {
  const r = length(p);
  if (r < 1e-6) return scale(fallbackDir, minR);
  if (r < minR) return scale(p, minR / r);
  if (r > maxR) return scale(p, maxR / r);
  return p;
}

/** Fit an exact 3D cubic Bezier passing through p0 (t=0), q1 (t=1/3), q2 (t=2/3), p1 (t=1). */
function fitCubicBezier4(p0: WorldPoint, q1: WorldPoint, q2: WorldPoint, p1: WorldPoint): [WorldPoint, WorldPoint, WorldPoint, WorldPoint] {
  const c1: WorldPoint = {
    x: (-5 * p0.x + 18 * q1.x - 9 * q2.x + 2 * p1.x) / 6,
    y: (-5 * p0.y + 18 * q1.y - 9 * q2.y + 2 * p1.y) / 6,
    z: (-5 * p0.z + 18 * q1.z - 9 * q2.z + 2 * p1.z) / 6,
  };
  const c2: WorldPoint = {
    x: (2 * p0.x - 9 * q1.x + 18 * q2.x - 5 * p1.x) / 6,
    y: (2 * p0.y - 9 * q1.y + 18 * q2.y - 5 * p1.y) / 6,
    z: (2 * p0.z - 9 * q1.z + 18 * q2.z - 5 * p1.z) / 6,
  };
  return [p0, c1, c2, p1];
}

function radialRoute(world: SpatialWorld, index: GranularityIndex, connection: Connection,
  from: WorldPoint, to: WorldPoint, lane: number, rootDepthOffset: number): RoutedCurve {
  const surface = world.shape.surface!;
  const radius = surface.radius;
  const a = unit(from), b = unit(to);
  const forward = connection.from.localeCompare(connection.to) <= 0;
  const [first, last] = forward ? [a, b] : [b, a];
  const product = cross(first, last);
  const normal = length(product) > 1e-5 ? unit(product) : perpendicular(first);
  const cosine = Math.max(-1, Math.min(1, dot(a, b)));
  const theta = Math.acos(cosine);
  const guide = cosine < -0.94 ? antipodalGuide(first, connection.line.id) : undefined;
  const bow = Math.tanh(lane * 0.28) * Math.min(world.shape.spacing * 0.26, radius * 0.052);
  const owner = (id: string) => world.nodes.get(id)?.owner ?? id;
  const fromOwner = owner(connection.from), toOwner = owner(connection.to);

  if (fromOwner === toOwner && connection.line.kind === 'edge') {
    const coordA = surface.nodeCoords?.get(connection.from);
    const coordB = surface.nodeCoords?.get(connection.to);
    const steps = 12;
    if (coordA && coordB && coordA.patchId === coordB.patchId) {
      const dx = coordB.x - coordA.x, dy = coordB.y - coordA.y;
      const dist2d = Math.hypot(dx, dy);
      const nx = dist2d > 1e-4 ? -dy / dist2d : 0;
      const ny = dist2d > 1e-4 ? dx / dist2d : 0;
      const dirSign = forward ? 1 : -1;
      const bow2d = lane ? Math.tanh(lane * 0.35) * Math.min(world.shape.spacing * 0.22, dist2d * 0.14) * dirSign : 0;
      const lifted: WorldPoint[] = [];
      let valid = true;
      for (let i = 0; i <= steps; i++) {
        if (i === 0) { lifted.push(from); continue; }
        if (i === steps) { lifted.push(to); continue; }
        const t = i / steps;
        const bend = bow2d * Math.sin(Math.PI * t);
        const pt = surface.liftInPatch(coordA.patchId, coordA.x + dx * t + nx * bend, coordA.y + dy * t + ny * bend, 1.005);
        if (!pt) { valid = false; break; }
        lifted.push(pt);
      }
      if (valid) {
        const seg = fitCubicBezier4(lifted[0], lifted[4], lifted[8], lifted[12]);
        return { points: lifted, bezierSegments: [seg], inSphereCore: false };
      }
    }
    const pts = Array.from({ length: steps + 1 }, (_, i) => {
      if (i === 0) return from;
      if (i === steps) return to;
      const t = i / steps;
      const direction = guide ? (t <= 0.5 ? greatCircle(a, guide, t * 2) : greatCircle(guide, b, t * 2 - 1))
        : greatCircle(a, b, t);
      return scale(unit(add(direction, scale(normal, bow / radius * Math.sin(Math.PI * t)))), radius * 1.006);
    });
    const seg = fitCubicBezier4(pts[0], pts[4], pts[8], pts[12]);
    return { points: pts, bezierSegments: [seg], inSphereCore: false };
  }

  const ancestors = new Set<string>();
  for (let id: string | undefined = fromOwner; id; id = index.parents.get(id)) ancestors.add(id);
  let lca = toOwner;
  while (!ancestors.has(lca) && index.parents.has(lca)) lca = index.parents.get(lca)!;
  const rawDepth = world.groups.get(lca)?.depth ?? 0;
  const depth = Math.max(0, rawDepth - rootDepthOffset);

  // Smooth distance ramp & forward alignment: prevents harsh reverse hairpin elbows when a node
  // sits on the far side of its chapter opposite the destination, while preserving clean Holten HEB bundling.
  const distFactor = Math.max(0, Math.min(1, (theta - 0.12) / (Math.PI * 0.68)));
  const isRelation = connection.line.kind === 'relation';

  function softHubDirection(selfDir: WorldPoint, destDir: WorldPoint, group: string) {
    const leafDir = surface.patches.get(group)?.anchorDir;
    let branch = group, parent = index.parents.get(branch);
    while (branch !== lca && parent && parent !== lca) {
      branch = parent;
      parent = index.parents.get(branch);
    }
    const branchDir = branch !== lca ? surface.patches.get(branch)?.anchorDir : undefined;
    const targetHub = branchDir ?? leafDir;
    if (!targetHub) return unit(mix(selfDir, destDir, 0.25));

    // Check whether pulling toward `targetHub` agrees with heading toward `destDir` on the tangent plane.
    const toDestTan = subtract(destDir, scale(selfDir, dot(selfDir, destDir)));
    const toHubTan = subtract(targetHub, scale(selfDir, dot(selfDir, targetHub)));
    const destLen = length(toDestTan), hubLen = length(toHubTan);
    const alignment = destLen > 1e-4 && hubLen > 1e-4
      ? dot(scale(toDestTan, 1 / destLen), scale(toHubTan, 1 / hubLen))
      : 1;
    // When hub lies behind the node relative to destination (alignment < 0), attenuate sideways pull
    // and blend softly toward the forward chord so the curve dives smoothly without a hairpin kink.
    const alignFactor = Math.max(0.18, 0.52 + 0.48 * alignment);
    const basePull = isRelation ? 0.28 * distFactor : (0.48 + 0.24 * distFactor) * alignFactor;
    const local = leafDir && leafDir !== targetHub
      ? unit(mix(selfDir, leafDir, (isRelation ? 0.20 : 0.28) * alignFactor * distFactor))
      : selfDir;
    const towardHub = unit(mix(local, targetHub, basePull));
    // Gentle forward lead along the great circle ensures monotonic departure tangent.
    return unit(mix(towardHub, destDir, 0.14 + 0.08 * (1 - Math.max(0, alignment))));
  }

  const hubADir = softHubDirection(a, b, fromOwner);
  const hubBDir = softHubDirection(b, a, toOwner);
  const midpoint = add(hubADir, hubBDir);
  const apexDir = guide ?? (length(midpoint) > 0.08 ? unit(midpoint) : antipodalGuide(first, connection.line.id));

  const curveDepth = Math.pow(distFactor, 0.85);
  const apexShell = depth === 0
    ? 0.92 - 0.54 * curveDepth
    : 0.94 - (0.26 + 0.08 * Math.exp(-(depth - 1) / 2)) * curveDepth;
  // Dive cleanly inward right after leaving the surface instead of hugging 0.98R sideways.
  const gateShell = depth === 0
    ? 0.93 - 0.26 * distFactor
    : 0.95 - 0.18 * distFactor;

  const lateralScale = isRelation ? (0.50 + 0.45 * distFactor) : 0.22;
  const lateral = scale(normal, bow * lateralScale);
  const p0 = from;
  const p1 = clampRadius(add(scale(hubADir, radius * gateShell), scale(lateral, 0.42)), radius * 0.24, radius * 0.96, hubADir);
  const p2 = clampRadius(add(scale(apexDir, radius * apexShell), lateral), radius * 0.24, radius * 0.96, apexDir);
  const p3 = clampRadius(add(scale(hubBDir, radius * gateShell), scale(lateral, 0.42)), radius * 0.24, radius * 0.96, hubBDir);
  const p4 = to;

  // Exact C2-continuous clamped cubic B-spline with 2 exact cubic Bezier segments.
  const qLeft = mix(p1, p2, 0.5);
  const qRight = mix(p2, p3, 0.5);
  const mid = mix(qLeft, qRight, 0.5);
  const bezierSegments: [WorldPoint, WorldPoint, WorldPoint, WorldPoint][] = [
    [p0, p1, qLeft, mid],
    [mid, qRight, p3, p4],
  ];
  const halfSteps = 8;
  const totalSteps = halfSteps * 2;
  const points = Array.from({ length: totalSteps + 1 }, (_, i) => {
    if (i === 0) return p0;
    if (i === totalSteps) return p4;
    return i <= halfSteps
      ? cubic(p0, p1, qLeft, mid, i / halfSteps)
      : cubic(mid, qRight, p3, p4, (i - halfSteps) / halfSteps);
  });
  return { points, bezierSegments, inSphereCore: apexShell < 0.88 };
}

function nebulaRoute(from: WorldPoint, to: WorldPoint, lane: number, reverse: boolean, spacing: number) {
  if (!lane) return [from, to];
  const along = reverse ? subtract(from, to) : subtract(to, from);
  const normal = perpendicular(unit(along));
  const bow = Math.tanh(lane * 0.4) * Math.min(spacing * 0.25, length(along) * 0.12);
  return [from, ...[0.25, 0.5, 0.75].map(t => add(mix(from, to, t), scale(normal, bow * 4 * t * (1 - t)))), to];
}

export function sphericalLines(world: SpatialWorld, index: GranularityIndex, scene: GranularityProjection): SpatialLine[] {
  const isSurface = Boolean(world.shape.surface);
  const rootDepthOffset = isSurface ? effectiveRootDepth(world, index) : 0;
  const anchor = (id: string) => sphereAnchor(world, id);
  const owner = (id: string) => world.nodes.get(id)?.owner ?? id;
  const connections: Connection[] = [];
  const lines: SpatialLine[] = [];
  for (const edge of scene.edges) {
    const [from, to] = projectedEdgeEndpoints(scene, edge);
    const edgeId = edge.edgeId;
    if (index.edgeScopes.get(edgeId) === 'outside') {
      const a = anchor(from), b = anchor(to), endpoint = a ?? b;
      if (!endpoint) continue;
      const radial = unit(endpoint);
      const direction = length(radial) > 0 ? radial : { x: a ? 1 : -1, y: 0, z: 0 };
      const distance = world.shape.surface ? world.shape.surface.radius * 0.18 : world.shape.spacing * 0.72;
      const stub = add(endpoint, scale(direction, distance));
      lines.push({ id: edgeId, kind: 'outside', points: a ? [a, stub] : [stub, b!], count: 1,
        directed: edge.directed, name: edge.edgeContent || '画布外关系', displayIds: [from, to] });
      continue;
    }
    if (from === to) continue;
    const sourceGroupId = owner(from), targetGroupId = owner(to);
    const crossSubgraph = sourceGroupId !== targetGroupId ? { sourceGroupId, targetGroupId } : undefined;
    connections.push({ from, to, line: { id: edgeId, kind: 'edge', count: 1, directed: edge.directed,
      name: edge.edgeContent || '知识关系', crossSubgraph, displayIds: [from, to] } });
  }
  for (const relation of scene.relations) {
    const { id, sourceSubgraphId: from, targetSubgraphId: to, directed, memberEdgeIds, summary } = relation;
    if (from === to) continue;
    const count = memberEdgeIds.length;
    const name = [world.groups.get(from)?.name ?? world.nodes.get(from)?.name, directed ? '→' : '—', world.groups.get(to)?.name ?? world.nodes.get(to)?.name,
      '·', count + ' 条关系', summary].filter(Boolean).join(' ');
    connections.push({ from, to, line: { id, kind: 'relation', count, directed, name, displayIds: [from, to] } });
  }
  const pairs = new Map<string, Connection[]>();
  for (const connection of connections) {
    const key = JSON.stringify([connection.from, connection.to].sort());
    const list = pairs.get(key);
    if (list) list.push(connection); else pairs.set(key, [connection]);
  }
  for (const samePair of pairs.values()) {
    const summaries = samePair.filter(c => c.line.kind === 'relation');
    const originals = samePair.filter(c => c.line.kind === 'edge');
    function route(set: Connection[], offset: number) {
      set.sort((a, b) => a.line.id.localeCompare(b.line.id));
      set.forEach((connection, i) => {
        const from = anchor(connection.from), to = anchor(connection.to);
        if (!from || !to) return;
        const lane = i - (set.length - 1) / 2 + offset;
        const routed = isSurface
          ? radialRoute(world, index, connection, from, to, lane, rootDepthOffset)
          : { points: nebulaRoute(from, to, lane, connection.from.localeCompare(connection.to) > 0, world.shape.spacing) };
        const points = routed.points;
        const motionPoints = points.length >= 13 && connection.line.kind === 'edge'
          ? points.filter((_, j) => j % 2 === 0) : undefined;
        lines.push({ ...connection.line, points, motionPoints, bezierSegments: routed.bezierSegments, inSphereCore: routed.inSphereCore });
      });
    }
    route(summaries, 0);
    route(originals, summaries.length ? (summaries.length + originals.length) / 2 : 0);
  }
  return lines;
}
