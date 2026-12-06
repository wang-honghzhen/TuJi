import { projectedEdgeEndpoints, type GranularityIndex, type GranularityProjection } from '../canvasGranularity';
import type { SpatialWorld } from '../granularSpatialGeometry';
import type { WorldPoint } from './layout.mjs';
import { fibonacciDirection } from './sphericalSurface.mjs';
import { sphereAnchor } from './sphericalBundles';
import { add, cross, dot, length, mix, origin, perpendicular, scale, subtract, unit } from './worldVectors';

export interface LocalNebulaOptions {
  /** World-space origin around which to place the focal core (defaults to `(0,0,0)`). */
  anchorCenter?: WorldPoint;
  /** Previous world-space node positions from an earlier neighbors focus, used for smooth continuity. */
  prevPositions?: ReadonlyMap<string, WorldPoint>;
}

function focusEnds(index: GranularityIndex, scene: GranularityProjection, focus: string) {
  const edge = index.edgesById.get(focus);
  if (edge) return projectedEdgeEndpoints(scene, edge).filter(id => scene.nodeIds.has(id));
  return [];
}

interface Particle {
  id: string;
  start: WorldPoint;
  pull: WorldPoint;
  min: number;
  max: number;
  pinned: boolean;
}

function solve(particles: Particle[], springs: [number, number][]) {
  const count = particles.length;
  if (count > 140) return particles.map(p => p.start);
  const x = new Float64Array(count), y = new Float64Array(count), z = new Float64Array(count);
  const fx = new Float64Array(count), fy = new Float64Array(count), fz = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    ({ x: x[i], y: y[i], z: z[i] } = particles[i].start);
  }
  for (let step = 0; step < 64; step++) {
    fx.fill(0); fy.fill(0); fz.fill(0);
    const end = Math.floor(count / 2);
    const pairsPerParticle = Math.min(end, 14);
    const start = step * pairsPerParticle;
    for (let visit = 0; visit < pairsPerParticle; visit++) {
      const offset = 1 + (start + visit) % end;
      const stop = offset * 2 === count ? end : count;
      for (let i = 0; i < stop; i++) {
        const j = i + offset < count ? i + offset : i + offset - count;
        const dx = x[i] - x[j], dy = y[i] - y[j], dz = z[i] - z[j];
        const d2 = dx * dx + dy * dy + dz * dz + 0.22;
        const strength = 0.62 / (d2 * Math.sqrt(d2));
        const rx = strength * dx, ry = strength * dy, rz = strength * dz;
        fx[i] += rx; fy[i] += ry; fz[i] += rz;
        fx[j] -= rx; fy[j] -= ry; fz[j] -= rz;
      }
    }
    for (let k = 0; k < springs.length; k++) {
      const [i, j] = springs[k];
      const dx = x[j] - x[i], dy = y[j] - y[i], dz = z[j] - z[i];
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      // Spacious rest length lets sparse 3D neighborhoods fan generously across widescreen viewports (#2).
      const strength = 0.042 * (distance - 1.76) / distance;
      const tx = dx * strength, ty = dy * strength, tz = dz * strength;
      fx[i] += tx; fy[i] += ty; fz[i] += tz;
      fx[j] -= tx; fy[j] -= ty; fz[j] -= tz;
    }
    const rate = 0.28 - 0.0028 * step;
    for (let i = 0; i < count; i++) {
      const { pinned, pull, min, max } = particles[i];
      if (pinned) continue;
      const nx = x[i] + rate * (fx[i] + (pull.x - x[i]) * 0.13 - 0.008 * x[i]);
      const ny = y[i] + rate * (fy[i] + (pull.y - y[i]) * 0.13 - 0.008 * y[i]);
      const nz = z[i] + rate * (fz[i] + (pull.z - z[i]) * 0.13 - 0.008 * z[i]);
      const r = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const clamp = Math.max(min, Math.min(max, r)) / r;
      x[i] = nx * clamp; y[i] = ny * clamp; z[i] = nz * clamp;
    }
  }
  return particles.map((_, i) => ({ x: x[i], y: y[i], z: z[i] }));
}

/**
 * Compact subgraph-clustered 3D nebula shared by BOTH Layered 3D and Sphere 3D Neighbors mode (7A).
 * Focus is strictly a node or original edge; edges are shortened cleanly without needing jump arrows,
 * sibling neighbors from the same subgraph cluster naturally into well-separated 3D sectors, and
 * optional `anchorCenter` / `prevPositions` enable seamless 3-stage camera-follow transitions (#3).
 */
export function localNebulaLayout(
  world: SpatialWorld,
  index: GranularityIndex,
  scene: GranularityProjection,
  focus: string,
  mountedGroupIds: ReadonlySet<string>,
  entryYaw: number,
  options?: LocalNebulaOptions,
): SpatialWorld {
  const center = options?.anchorCenter ?? origin;
  const prevPositions = options?.prevPositions;
  const spacing = world.shape.spacing;
  const ends = focusEnds(index, scene, focus);
  const pinPair = ends.length === 2 && ends[0] !== ends[1];
  const a = ends[0] ? sphereAnchor(world, ends[0]) : undefined;
  const b = ends[1] ? sphereAnchor(world, ends[1]) : undefined;
  const focal = a && b ? mix(a, b, 0.5) : a ?? sphereAnchor(world, focus) ?? origin;
  const ids = [...new Set([...scene.nodeIds, ...mountedGroupIds, ...ends])].sort((x, y) => x.localeCompare(y));

  const exactPrevPinned = new Map<string, WorldPoint>();
  const spreadScaleX = 1.24, spreadScaleY = 1.06, spreadScaleZ = 0.86;
  const pinned = new Map<string, WorldPoint>();
  if (pinPair) {
    const prevA = prevPositions?.get(ends[0]);
    const prevB = prevPositions?.get(ends[1]);
    const invSpacing = 1 / Math.max(1e-4, spacing);
    const prevDist = prevA && prevB ? length(subtract(prevB, prevA)) * invSpacing : 0;
    if (prevA && prevB && prevDist >= 0.45 && prevDist <= 6.5) {
      // Pin both already-displayed endpoints at their exact live 3D coords (0px Beat-1 jump on node -> edge, P1-5).
      const relA = subtract(prevA, center);
      const relB = subtract(prevB, center);
      pinned.set(ends[0], { x: (relA.x * invSpacing) / spreadScaleX, y: (relA.y * invSpacing) / spreadScaleY, z: (relA.z * invSpacing) / spreadScaleZ });
      pinned.set(ends[1], { x: (relB.x * invSpacing) / spreadScaleX, y: (relB.y * invSpacing) / spreadScaleY, z: (relB.z * invSpacing) / spreadScaleZ });
      exactPrevPinned.set(ends[0], prevA);
      exactPrevPinned.set(ends[1], prevB);
    } else {
      let axis: WorldPoint = { x: Math.cos(entryYaw), y: -Math.sin(entryYaw), z: 0 };
      if (prevA && prevB) {
        const diff = subtract(prevB, prevA);
        if (length(diff) > 1e-4) axis = unit(diff);
      }
      pinned.set(ends[0], scale(axis, -1.16));
      pinned.set(ends[1], scale(axis, 1.16));
    }
  } else if (index.nodeIds.has(focus) || ends.length === 1) {
    pinned.set(ends[0] ?? focus, origin);
  }

  const crowd = Math.sqrt(Math.max(1, ids.length));
  const externalRadius = Math.min(3.9, 1.70 + crowd * 0.34);
  const initialDir = (id: string, i: number) => {
    const delta = subtract(sphereAnchor(world, id) ?? focal, focal);
    return length(delta) > 1e-5 ? unit(delta) : fibonacciDirection(i, Math.max(1, ids.length));
  };

  // Compute distinct separated 3D sector directions per owning subgraph so same-subgraph
  // neighbors naturally form readable spatial clusters (7A).
  const owners = [...new Set(ids.filter(id => !pinned.has(id)).map(id => world.nodes.get(id)?.owner ?? id))].sort();
  const groupSector = new Map<string, WorldPoint>();
  owners.forEach((ownerId, idx) => {
    groupSector.set(ownerId, initialDir(ownerId, idx));
  });
  if (owners.length >= 2) {
    const dirs = owners.map(id => ({ ...groupSector.get(id)! }));
    for (let iter = 0; iter < 14; iter++) {
      for (let i = 0; i < dirs.length; i++) {
        for (let j = i + 1; j < dirs.length; j++) {
          const diff = subtract(dirs[i], dirs[j]);
          const d = length(diff);
          const minSep = Math.min(1.15, 2.2 / Math.sqrt(dirs.length));
          if (d < minSep) {
            const pushDir = d > 1e-4 ? scale(diff, 1 / d) : fibonacciDirection(i * 5 + j, dirs.length * 6);
            const push = (minSep - d) * 0.32;
            dirs[i] = unit(add(dirs[i], scale(pushDir, push)));
            dirs[j] = unit(subtract(dirs[j], scale(pushDir, push)));
          }
        }
      }
    }
    owners.forEach((ownerId, idx) => groupSector.set(ownerId, dirs[idx]));
  }

  const particles: Particle[] = ids.map((id, i) => {
    const pin = pinned.get(id);
    const radius = externalRadius * (0.90 + (i % 3) * 0.10);
    const owner = world.nodes.get(id)?.owner ?? id;
    const rawDir = initialDir(id, i);
    const sectorDir = groupSector.get(owner) ?? rawDir;
    const clusteredDir = unit(mix(rawDir, sectorDir, 0.52));
    const jittered = unit(add(clusteredDir, scale(fibonacciDirection(i, Math.max(1, ids.length)), 0.14)));
    const min = 1.08;
    const max = externalRadius * 1.44;

    let start = pin ?? scale(jittered, Math.max(min, radius));
    let pull = scale(clusteredDir, radius);
    let isPinned = Boolean(pin);
    if (!pin && prevPositions?.has(id)) {
      const livePt = prevPositions.get(id)!;
      const diff = subtract(livePt, center);
      const invSpacing = 1 / Math.max(1e-4, spacing);
      const prevUnspread: WorldPoint = {
        x: (diff.x * invSpacing) / spreadScaleX,
        y: (diff.y * invSpacing) / spreadScaleY,
        z: (diff.z * invSpacing) / spreadScaleZ,
      };
      const prevLen = length(prevUnspread);
      if (prevLen >= 0.72 && prevLen <= max * 1.35) {
        // Keep surviving focus/shared nodes pinned at their exact live 3D coordinates so Beat 1 has 0px jump (#1).
        start = prevUnspread;
        pull = prevUnspread;
        isPinned = true;
        exactPrevPinned.set(id, livePt);
      } else if (prevLen > 0.15) {
        const clampedLen = Math.max(min, Math.min(max, prevLen));
        const prevDir = scale(prevUnspread, 1 / prevLen);
        start = scale(prevDir, clampedLen);
        pull = scale(unit(mix(prevDir, clusteredDir, 0.28)), Math.max(min, Math.min(max, (clampedLen + radius) * 0.5)));
      }
    }
    return { id, start, pull, min, max, pinned: isPinned };
  });

  const free = particles.filter(p => !p.pinned);
  let positions: WorldPoint[];
  if (free.length <= 3 && !prevPositions?.size) {
    if (free.length >= 2) {
      const mean = free.reduce((sum, p) => add(sum, unit(p.start)), origin);
      const axis = length(mean) > 0.05 ? unit(mean) : unit(free[0].start);
      const seed = unit(free[0].start);
      const projected = subtract(seed, scale(axis, dot(seed, axis)));
      const right = length(projected) > 0.05 ? unit(projected) : perpendicular(axis);
      const up = cross(axis, right);
      const ordered = [...free].sort((p, q) =>
        Math.atan2(dot(p.start, up), dot(p.start, right)) - Math.atan2(dot(q.start, up), dot(q.start, right)));
      ordered.forEach((p, i) => {
        const phase = free.length === 2 ? (i === 0 ? 0 : Math.PI * 0.88) : i * Math.PI * 2 / 3;
        const ring = add(scale(right, Math.cos(phase)), scale(up, Math.sin(phase)));
        p.start = scale(unit(add(scale(axis, 0.42 + i * 0.12), ring)), externalRadius);
      });
    }
    positions = particles.map(p => p.start);
  } else {
    const slots = new Map(ids.map((id, i) => [id, i]));
    const springs: [number, number][] = [];
    const seen = new Set<number>();
    function attach(from: string, to: string) {
      const i = slots.get(from), j = slots.get(to);
      if (i === undefined || j === undefined || i === j) return;
      const key = Math.min(i, j) * ids.length + Math.max(i, j);
      if (seen.has(key)) return;
      seen.add(key);
      springs.push([i, j]);
    }
    for (const edge of scene.edges) attach(...projectedEdgeEndpoints(scene, edge));
    for (const relation of scene.relations) attach(relation.sourceSubgraphId, relation.targetSubgraphId);
    positions = solve(particles, springs);
  }

  // Light widescreen-friendly ellipsoidal spread uses horizontal viewport area generously (#2).
  const local = new Map(particles.map(({ id, pinned: isPinned }, i) => {
    const exactLive = exactPrevPinned.get(id);
    if (exactLive) return [id, exactLive];
    const p = positions[i];
    const spread: WorldPoint = isPinned
      ? scale(p, spacing)
      : { x: p.x * spacing * spreadScaleX, y: p.y * spacing * spreadScaleY, z: p.z * spacing * spreadScaleZ };
    return [id, add(center, spread)];
  }));
  const nodes = world.shape.nodes.filter(n => local.has(n.id)).map(n => ({ ...n, p: local.get(n.id)! }));
  const groups = world.shape.groups.map(g => ({
    ...g,
    center: local.get(g.id) ?? center,
    radius: spacing * 0.19,
    halfWidth: spacing * 0.19,
    halfHeight: spacing * 0.19,
  }));
  return {
    ...world,
    nebula: true,
    nebulaCenter: center,
    shape: { ...world.shape, surface: undefined, nodes, groups: groups.filter(g => local.has(g.id)) },
    nodes: new Map(nodes.map(n => [n.id, n])),
    groups: new Map(groups.map(g => [g.id, g])),
  };
}
