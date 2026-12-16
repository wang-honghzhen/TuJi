import type { CanvasViewport } from './canvasViewportStore';
import { projectedEdgeEndpoints, type GranularityIndex, type GranularityProjection, type ObservationScope } from './canvasGranularity';
import type { SpatialMode, SpatialWorld } from './granularSpatialGeometry';
import { spatialAnchor } from './granularSpatialGeometry';
import { platformCorners } from './projectSpatialInk';
import { createSpatialProjection, DEFAULT_SPATIAL_CAMERA, panSpatialCamera, shiftSpatialCameraScreen, SPHERE_PITCH_BOUNDS, type SpatialCamera, type SpatialPoint } from './spatialProjection';
import type { WorldPoint } from './spatialGeometry/layout.mjs';
import { sphereAnchor } from './spatialGeometry/sphericalBundles';
import { add, dot, length, origin, perpendicular, scale, subtract, unit } from './spatialGeometry/worldVectors';
import type { Point, Rect } from '../v3/types';
import { orientGlobeAt, READING_RATIO, transferOffset } from './viewTransfer';

export type CanvasViewKind = '2d' | 'layered' | 'sphere';

export interface TransferFrame {
  id?: string;
  /** Visible object closest to the viewport center before switching views. */
  centerId?: string;
  ids?: string[];
  u: number;
  v: number;
  /** Exact world zoom in 2D / layered views (1:1 world units). */
  worldZoom?: number;
  /** Shared 2D / layered scale to restore after an uninterrupted visit to the globe. */
  readingZoom?: number;
  /** World X/Y at safe viewport center (used for 2D ↔ layered). */
  worldCenter?: Point;
  /** Zoom divided by full-world fit zoom (invariant scale for 1/2 ↔ 3). */
  overviewRatio?: number;
  zoomRatio?: number;
  /** True when user explicitly selected object(s) (vs fallback viewport center object). */
  hasSelection?: boolean;
  /** True when all selected `ids` fit inside the safe viewport before switching views. */
  allSelectedInView?: boolean;
  scaleKind?: 'node' | 'group' | 'set' | 'overview';
  yaw?: number;
  pitch?: number;
  fromMode?: CanvasViewKind;
  scope?: ObservationScope;
}

export interface ViewportSnapshot {
  viewKind: CanvasViewKind;
  anchorId?: string;
  world2d?: Point;
  view2d?: CanvasViewport;
  camera3d?: { mode: SpatialMode; camera: SpatialCamera; worldAnchor?: WorldPoint };
  zoomRatio?: number;
  /** True when the origin point was already inside the safe area right after the jump (zoom-only jump). */
  zoomOnly?: boolean;
}

export interface OffscreenTarget {
  id: string;
  name: string;
  screen: Point;
}

export interface OffscreenArrowCluster {
  key: string;
  ids: string[];
  names: string[];
  count: number;
  x: number;
  y: number;
  angleDeg: number;
  edge: 'left' | 'right' | 'top' | 'bottom';
}

export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
export const asCameraPoint = (p: WorldPoint): SpatialPoint => ({ x: p.x, y: p.z, z: p.y });
export const shortestAngleDelta = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));

export function safeViewportRect(
  viewportSize: { width: number; height: number },
  insets: { left: number; right: number },
  bottomInset: number,
): Rect {
  const left = insets.left + 20;
  const top = 64;
  const right = Math.max(left + 120, viewportSize.width - insets.right - 20);
  const bottom = Math.max(top + 100, viewportSize.height - Math.max(0, bottomInset) - 18);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function pointInRect(p: Point, r: Rect, pad = 0): boolean {
  return p.x >= r.x + pad && p.x <= r.x + r.width - pad && p.y >= r.y + pad && p.y <= r.y + r.height - pad;
}

export function rectBounds(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const r of rects) {
    left = Math.min(left, r.x);
    top = Math.min(top, r.y);
    right = Math.max(right, r.x + r.width);
    bottom = Math.max(bottom, r.y + r.height);
  }
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

export function framePlanarRects(
  rects: readonly Rect[],
  safeArea: Rect,
  currentZoom: number,
  options: { kind?: 'node' | 'edge' | 'group' | 'set'; preferredZoom?: number; anchorUV?: { u: number; v: number } } = {},
): CanvasViewport | null {
  const bounds = rectBounds(rects);
  if (!bounds) return null;
  const kind = options.kind ?? (rects.length === 1 ? 'node' : 'set');
  const fitAll = Math.min((safeArea.width * 0.82) / bounds.width, (safeArea.height * 0.80) / bounds.height);
  let zoom: number;
  if (kind === 'node' || kind === 'edge') {
    // Nodes and edges share a single consistent reading zoom so Shift+click / F never jumps wildly in scale.
    const comfortable = currentZoom >= 0.92 && currentZoom <= 1.24 ? currentZoom : 1.05;
    const base = options.preferredZoom ?? comfortable;
    zoom = clamp(base, 0.92, 1.24);
    if (kind === 'node' && fitAll < zoom) zoom = clamp(fitAll, 0.45, zoom);
  } else if (kind === 'group') {
    const groupFit = Math.min((safeArea.width * 0.72) / bounds.width, (safeArea.height * 0.70) / bounds.height);
    zoom = clamp(options.preferredZoom ? Math.min(groupFit, options.preferredZoom) : groupFit, 0.22, 1.25);
  } else {
    zoom = clamp(options.preferredZoom ? Math.min(fitAll, options.preferredZoom) : fitAll, 0.18, 1.25);
  }

  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  let screenX = safeArea.x + safeArea.width / 2;
  let screenY = safeArea.y + safeArea.height / 2;
  if (options.anchorUV) {
    const u = clamp(options.anchorUV.u, 0.16, 0.84);
    const v = clamp(options.anchorUV.v, 0.16, 0.84);
    const candidateX = safeArea.x + safeArea.width * u;
    const candidateY = safeArea.y + safeArea.height * v;
    const halfW = (bounds.width * zoom) / 2;
    const halfH = (bounds.height * zoom) / 2;
    if (
      candidateX - halfW >= safeArea.x + 8 &&
      candidateX + halfW <= safeArea.x + safeArea.width - 8 &&
      candidateY - halfH >= safeArea.y + 8 &&
      candidateY + halfH <= safeArea.y + safeArea.height - 8
    ) {
      screenX = candidateX;
      screenY = candidateY;
    }
  }
  return { x: screenX - cx * zoom, y: screenY - cy * zoom, zoom };
}

/** Pick the largest readable subset of rects that fits at >= minReadableZoom, prioritizing the first target on ties. */
export function selectReadablePlanarCluster<T extends { id: string; rect: Rect }>(
  items: readonly T[],
  safeArea: Rect,
  minReadableZoom = 0.55,
): { primary: T[]; overflowCount: number } {
  if (items.length <= 1) return { primary: [...items], overflowCount: 0 };
  const allBounds = rectBounds(items.map(i => i.rect))!;
  const allFit = Math.min((safeArea.width * 0.84) / allBounds.width, (safeArea.height * 0.82) / allBounds.height);
  if (allFit >= minReadableZoom) return { primary: [...items], overflowCount: 0 };

  const centerOf = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  let best: T[] = [items[0]];
  let bestHasFirst = true;
  const maxSeeds = Math.min(items.length, 16);
  for (let s = 0; s < maxSeeds; s++) {
    const seed = items[s];
    const seedCenter = centerOf(seed.rect);
    const ordered = [...items].sort((a, b) => {
      const ca = centerOf(a.rect), cb = centerOf(b.rect);
      return Math.hypot(ca.x - seedCenter.x, ca.y - seedCenter.y) - Math.hypot(cb.x - seedCenter.x, cb.y - seedCenter.y);
    });
    const cluster: T[] = [ordered[0]];
    let box = ordered[0].rect;
    for (let i = 1; i < ordered.length; i++) {
      const next = ordered[i];
      const merged = rectBounds([box, next.rect])!;
      const fit = Math.min((safeArea.width * 0.84) / merged.width, (safeArea.height * 0.82) / merged.height);
      if (fit >= minReadableZoom) {
        cluster.push(next);
        box = merged;
      }
    }
    const hasFirst = cluster.includes(items[0]);
    if (cluster.length > best.length || (cluster.length === best.length && hasFirst && !bestHasFirst)) {
      best = cluster;
      bestHasFirst = hasFirst;
    }
  }
  return { primary: best, overflowCount: items.length - best.length };
}

export function isPlanarRectsComfortable(
  rects: readonly Rect[],
  view: CanvasViewport,
  safeArea: Rect,
  minReadableZoom = 0.52,
): boolean {
  const bounds = rectBounds(rects);
  if (!bounds) return true;
  const left = view.x + bounds.x * view.zoom;
  const top = view.y + bounds.y * view.zoom;
  const right = left + bounds.width * view.zoom;
  const bottom = top + bounds.height * view.zoom;
  const inside = left >= safeArea.x + 6 && right <= safeArea.x + safeArea.width - 6
    && top >= safeArea.y + 6 && bottom <= safeArea.y + safeArea.height - 6;
  if (!inside) return false;
  const fitAll = Math.min((safeArea.width * 0.84) / bounds.width, (safeArea.height * 0.82) / bounds.height);
  const floor = Math.min(minReadableZoom, fitAll * 0.85);
  return view.zoom >= floor && view.zoom <= 2.4;
}

/** Smooth 2D interpolation that moves the screen center along a straight line while scaling zoom logarithmically. */
export function interpolatePlanarView(
  start: CanvasViewport,
  end: CanvasViewport,
  t: number,
  pivot: Point,
): CanvasViewport {
  if (t <= 0) return start;
  if (t >= 1) return end;
  const startWorldX = (pivot.x - start.x) / start.zoom;
  const startWorldY = (pivot.y - start.y) / start.zoom;
  const endWorldX = (pivot.x - end.x) / end.zoom;
  const endWorldY = (pivot.y - end.y) / end.zoom;
  const zoom = start.zoom * Math.pow(end.zoom / start.zoom, t);
  const wx = startWorldX + (endWorldX - startWorldX) * t;
  const wy = startWorldY + (endWorldY - startWorldY) * t;
  return { x: pivot.x - wx * zoom, y: pivot.y - wy * zoom, zoom };
}

function directionOf(camera: Pick<SpatialCamera, 'yaw' | 'pitch'>): WorldPoint {
  const horizontal = Math.cos(camera.pitch);
  return { x: Math.sin(camera.yaw) * horizontal, y: Math.cos(camera.yaw) * horizontal, z: Math.sin(camera.pitch) };
}

export function faceSpherePoint(point: WorldPoint, current: Pick<SpatialCamera, 'yaw' | 'pitch'>) {
  const reach = length(point);
  if (reach < 1e-7) return { yaw: current.yaw, pitch: current.pitch };
  return {
    yaw: Math.hypot(point.x, point.y) > 1e-6 ? Math.atan2(point.x, point.y) : current.yaw,
    pitch: clamp(Math.asin(clamp(point.z / reach, -1, 1)), ...SPHERE_PITCH_BOUNDS),
  };
}

export function clampGlobePan(camera: SpatialCamera, radius: number): SpatialCamera {
  const distance = length(camera.target);
  const limit = 0.95 * radius;
  const softStart = 0.90 * radius;
  if (distance <= softStart) return camera;
  const adjusted = limit - (limit - softStart) * Math.exp(-(distance - softStart) / (limit - softStart));
  return { ...camera, target: scale(camera.target, adjusted / distance) };
}

export function interpolateSpatialCamera(start: SpatialCamera, end: SpatialCamera, t: number, spherical = false): SpatialCamera {
  if (t <= 0) return start;
  if (t >= 1) return end;
  const ratio = end.zoom / Math.max(1e-6, start.zoom);
  const zoom = Number.isFinite(ratio) && ratio > 0 ? start.zoom * Math.pow(ratio, t) : start.zoom + (end.zoom - start.zoom) * t;
  let yaw = start.yaw + shortestAngleDelta(start.yaw, end.yaw) * t;
  let pitch = start.pitch + (end.pitch - start.pitch) * t;
  if (spherical) {
    const a = directionOf(start), b = directionOf(end);
    const cosine = clamp(dot(a, b), -1, 1);
    if (cosine < 0.9999) {
      const angle = Math.acos(cosine) * t;
      const across = subtract(b, scale(a, cosine));
      const tangent = length(across) > 1e-6 ? unit(across) : perpendicular(a);
      ({ yaw, pitch } = faceSpherePoint(add(scale(a, Math.cos(angle)), scale(tangent, Math.sin(angle))), { yaw, pitch }));
    }
  }
  return {
    target: {
      x: start.target.x + (end.target.x - start.target.x) * t,
      y: start.target.y + (end.target.y - start.target.y) * t,
      z: start.target.z + (end.target.z - start.target.z) * t,
    },
    yaw, pitch, zoom,
  };
}

/** Compute bounding fit for currently visible scene in 3D (respecting filters like selected / neighbors). */
export function fitSpatialScene(
  world: SpatialWorld,
  scene: GranularityProjection | undefined,
  width: number,
  height: number,
  orientation?: Pick<SpatialCamera, 'yaw' | 'pitch'>,
  visibleGroupIds?: ReadonlySet<string>,
): SpatialCamera {
  const globe = world.shape.surface;
  const globeHome = globe && !orientation ? faceSpherePoint(globe.homeDirection, DEFAULT_SPATIAL_CAMERA) : undefined;
  const base: SpatialCamera = {
    ...DEFAULT_SPATIAL_CAMERA,
    yaw: orientation?.yaw ?? globeHome?.yaw ?? DEFAULT_SPATIAL_CAMERA.yaw,
    pitch: orientation?.pitch ?? globeHome?.pitch ?? DEFAULT_SPATIAL_CAMERA.pitch,
  };
  if (world.nebula) {
    const center = world.nebulaCenter ?? origin;
    const target = asCameraPoint(center);
    const project = createSpatialProjection({ ...base, target, zoom: 1 }, { width: 0, height: 0 }).point;
    const fitNodes = scene ? world.shape.nodes.filter(n => scene.nodeIds.has(n.id)) : world.shape.nodes;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const padX = world.shape.spacing * 0.24;
    const padY = world.shape.spacing * 0.26;
    for (const n of fitNodes) {
      const q = project(asCameraPoint(n.p));
      if (q.x - padX < minX) minX = q.x - padX;
      if (q.x + padX > maxX) maxX = q.x + padX;
      if (q.y - padY < minY) minY = q.y - padY;
      if (q.y + padY > maxY) maxY = q.y + padY;
    }
    if (!Number.isFinite(minX)) {
      minX = -world.shape.spacing; maxX = world.shape.spacing;
      minY = -world.shape.spacing; maxY = world.shape.spacing;
    }
    // Use true asymmetric screen bounds instead of symmetric max(|x|) so sparse neighborhoods
    // expand generously across 86% × 82% of the viewport (#2).
    const spanX = Math.max(world.shape.spacing * 1.25, maxX - minX);
    const spanY = Math.max(world.shape.spacing * 1.15, maxY - minY);
    const topReserve = Math.min(height * 0.08, 46);
    const usableHeight = Math.max(140, height - topReserve);
    const zoom = clamp(Math.min((width * 0.86) / spanX, (usableHeight * 0.82) / spanY), 0.001, 3.8);
    const shiftX = -zoom * (minX + maxX) * 0.5;
    const shiftY = -zoom * (minY + maxY) * 0.5 + topReserve * 0.35;
    return shiftSpatialCameraScreen({ ...base, target, zoom }, shiftX, shiftY);
  }
  const globeForFit = world.shape.surface;
  if (globeForFit) {
    const overviewZoom = clamp(Math.min(width, height) * 0.41 / globeForFit.radius, 0.00001, 2.4);
    const groupFilter = visibleGroupIds ?? scene?.groupIds;
    const visibleGroups = scene && groupFilter
      ? world.shape.groups.filter(g => groupFilter.has(g.id) && g.parent != null)
      : [];
    const visibleNodes = scene ? world.shape.nodes.filter(n => scene.nodeIds.has(n.id)) : [];
    // Locked-center rolling globe (P1-8): ALWAYS keep `target = origin` even in filtered `selected`
    // scope (Home / double-click), rotating & zooming cleanly toward the selected subset.
    if (!scene || (!visibleNodes.length && !visibleGroups.length)) {
      return { ...base, target: origin, zoom: overviewZoom };
    }
    let sx = 0, sy = 0, sz = 0, count = 0;
    for (const n of visibleNodes) { sx += n.p.x; sy += n.p.y; sz += n.p.z; count++; }
    if (!count) {
      for (const g of visibleGroups) { sx += g.center.x; sy += g.center.y; sz += g.center.z; count++; }
    }
    const centroid: WorldPoint = count ? { x: sx / count, y: sy / count, z: sz / count } : { x: 0, y: 0, z: 0 };
    const facing = length(centroid) > 1e-4 ? faceSpherePoint(centroid, base) : { yaw: base.yaw, pitch: base.pitch };
    const camUnit: SpatialCamera = { target: origin, yaw: facing.yaw, pitch: facing.pitch, zoom: 1 };
    const proj = createSpatialProjection(camUnit, { width: 0, height: 0 }).point;
    const eqDepth = proj(origin).depth;
    let maxAbsX = 0, maxAbsY = 0, anyBack = false;
    const cover = (p: WorldPoint, pad: number) => {
      const q = proj(asCameraPoint(p));
      if (q.depth < eqDepth - globeForFit.radius * 0.08) anyBack = true;
      maxAbsX = Math.max(maxAbsX, Math.abs(q.x) + pad);
      maxAbsY = Math.max(maxAbsY, Math.abs(q.y) + pad);
    };
    for (const n of visibleNodes) cover(n.p, world.shape.spacing * 0.65);
    for (const g of visibleGroups) cover(g.center, scene.collapsedGroupIds.has(g.id) ? world.shape.spacing * 0.45 : g.radius);
    if (anyBack || maxAbsX <= 0 || maxAbsY <= 0) {
      return { target: origin, yaw: facing.yaw, pitch: facing.pitch, zoom: overviewZoom };
    }
    const minExtent = globeForFit.radius * 0.22;
    const fitZoom = Math.min((width * 0.42) / Math.max(minExtent, maxAbsX), (height * 0.40) / Math.max(minExtent, maxAbsY));
    return {
      target: origin,
      yaw: facing.yaw,
      pitch: facing.pitch,
      zoom: clamp(fitZoom, overviewZoom, Math.max(2.4, overviewZoom * 5.2)),
    };
  }
  const groupFilter = visibleGroupIds ?? scene?.groupIds;
  const visibleGroups = scene && groupFilter
    ? world.shape.groups.filter(g => groupFilter.has(g.id) && (g.parent != null || !globe && groupFilter.size === 1))
    : world.shape.groups;
  const visibleNodes = scene ? world.shape.nodes.filter(n => scene.nodeIds.has(n.id)) : [];
  const hasFilteredObjects = Boolean(scene && (visibleNodes.length > 0 || visibleGroups.length > 0));
  const groups = hasFilteredObjects ? visibleGroups : world.shape.groups;

  // Compute 3D centroid so orbit/zoom pivots naturally at the visible set's height & center.
  let sx = 0, sy = 0, sz = 0, count = 0;
  for (const n of visibleNodes) { sx += n.p.x; sy += n.p.y; sz += n.p.z; count++; }
  if (!count) {
    for (const g of groups) { sx += g.center.x; sy += g.center.y; sz += g.center.z; count++; }
  }
  const centroid: WorldPoint = count ? { x: sx / count, y: sy / count, z: sz / count } : { x: 0, y: 0, z: 0 };
  const target = asCameraPoint(centroid);
  const project = createSpatialProjection({ ...base, target, zoom: 1 }, { width: 0, height: 0 }).point;

  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  const expand = (p: WorldPoint, pad = 0) => {
    const q = project(asCameraPoint(p));
    left = Math.min(left, q.x - pad);
    right = Math.max(right, q.x + pad);
    top = Math.min(top, q.y - pad);
    bottom = Math.max(bottom, q.y + pad);
  };

  if (scene && visibleNodes.length > 0 && visibleGroups.length === 0) {
    const pad = world.shape.spacing * 1.28;
    for (const n of visibleNodes) expand(n.p, pad);
  } else {
    for (const g of groups) {
      if (g.shape === 'sphere') expand(g.center, scene?.collapsedGroupIds.has(g.id) ? world.shape.spacing * 0.35 : g.radius);
      else for (const c of platformCorners(g)) expand(c, 0);
    }
    const pad = world.shape.spacing * 0.55;
    for (const n of visibleNodes) expand(n.p, pad);
  }
  if (!Number.isFinite(left)) return base;

  const scale = clamp(
    Math.min((width * 0.86) / Math.max(1, right - left), (height * 0.82) / Math.max(1, bottom - top)),
    0.00001,
    2.4,
  );
  return shiftSpatialCameraScreen({ ...base, target, zoom: scale }, -scale * (left + right) / 2, -scale * (top + bottom) / 2);
}

function resolveSpatialEndpoints(
  world: SpatialWorld,
  index: GranularityIndex,
  id: string,
  scene?: GranularityProjection,
): { points: WorldPoint[]; kind: 'node' | 'edge' | 'relation' | 'group' | 'set'; groupRadius?: number } {
  const node = world.nodes.get(id);
  if (node) return { points: [node.p], kind: 'node' };
  const group = world.groups.get(id);
  if (group) {
    return group.shape === 'sphere'
      ? { points: [group.center], kind: 'group', groupRadius: scene?.collapsedGroupIds.has(id) ? world.shape.spacing * 0.55 : group.radius }
      : { points: platformCorners(group), kind: 'group' };
  }
  const edge = index.edgesById.get(id);
  if (edge) {
    const [source, target] = scene ? projectedEdgeEndpoints(scene, edge) : [edge.sourceNodeId, edge.targetNodeId];
    const a = sphereAnchor(world, source), b = sphereAnchor(world, target);
    const pts = [a, b].filter((p): p is WorldPoint => Boolean(p));
    return { points: pts, kind: 'edge' };
  }
  const rel = index.relations.get(id);
  if (rel) {
    const a = world.groups.get(rel.sourceSubgraphId), b = world.groups.get(rel.targetSubgraphId);
    if (world.shape.surface || world.nebula) {
      const pts = [sphereAnchor(world, rel.sourceSubgraphId), sphereAnchor(world, rel.targetSubgraphId)];
      return { points: pts.filter((p): p is WorldPoint => Boolean(p)), kind: 'relation' };
    }
    const pts: WorldPoint[] = [];
    for (const g of [a, b]) {
      if (!g) continue;
      if (g.shape === 'sphere') pts.push(g.center);
      else pts.push(...platformCorners(g));
    }
    return { points: pts, kind: 'relation' };
  }
  return { points: [], kind: 'set' };
}

/** Frame one or more 3D objects at a comfortable distance, unoccluding in sphere mode when needed. */
export function frameSpatialTargets(
  world: SpatialWorld,
  index: GranularityIndex,
  scene: GranularityProjection,
  ids: readonly string[],
  currentCamera: SpatialCamera,
  viewport: { width: number; height: number },
  mode: SpatialMode,
  options: {
    unocclude?: boolean;
    preserveZoom?: boolean;
    preferredZoom?: number;
    anchorUV?: { u: number; v: number };
    selectReadableCluster?: boolean;
    visibleGroupIds?: ReadonlySet<string>;
  } = {},
): SpatialCamera | null {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return null;

  // For scattered AI targets in 3D, pick a readable local cluster around the primary target.
  let chosenIds = uniqueIds;
  if (options.selectReadableCluster && uniqueIds.length > 1) {
    const anchors = uniqueIds.map(id => ({ id, p: spatialAnchor(world, id) ?? resolveSpatialEndpoints(world, index, id, scene).points[0] }))
      .filter((item): item is { id: string; p: WorldPoint } => Boolean(item.p));
    if (anchors.length > 1) {
      const maxSpan = world.shape.spacing * (mode === 'sphere' ? 8.5 : 9.5);
      let best: typeof anchors = [anchors[0]];
      for (const seed of anchors.slice(0, 12)) {
        const group = anchors.filter(a => Math.hypot(a.p.x - seed.p.x, a.p.y - seed.p.y, a.p.z - seed.p.z) <= maxSpan);
        if (group.length > best.length || (group.length === best.length && group.includes(anchors[0]) && !best.includes(anchors[0]))) {
          best = group;
        }
      }
      chosenIds = best.map(a => a.id);
    }
  }

  const allPoints: WorldPoint[] = [];
  const spheres: { center: WorldPoint; radius: number }[] = [];
  let singleKind: 'node' | 'edge' | 'relation' | 'group' | 'set' = chosenIds.length === 1 ? 'node' : 'set';
  for (const id of chosenIds) {
    const resolved = resolveSpatialEndpoints(world, index, id, scene);
    if (chosenIds.length === 1) singleKind = resolved.kind;
    allPoints.push(...resolved.points);
    if (resolved.groupRadius && resolved.points[0]) spheres.push({ center: resolved.points[0], radius: resolved.groupRadius });
    else if (mode === 'sphere') {
      const g = world.groups.get(id);
      if (g) spheres.push({ center: g.center, radius: g.radius });
    }
  }
  if (!allPoints.length) return null;

  const centroid: WorldPoint = {
    x: allPoints.reduce((s, p) => s + p.x, 0) / allPoints.length,
    y: allPoints.reduce((s, p) => s + p.y, 0) / allPoints.length,
    z: allPoints.reduce((s, p) => s + p.z, 0) / allPoints.length,
  };
  const primaryPoint = spatialAnchor(world, chosenIds[0]) ?? (length(centroid) > 1e-6 ? centroid : allPoints[0]);
  // Locked-center rolling globe: always rotate the target point cleanly to the front-center while
  // keeping the globe's center pinned at `origin` (never panning the sphere off center).
  const isRollingGlobe = Boolean(world.shape.surface);
  const target = isRollingGlobe ? origin : asCameraPoint(centroid);

  let yaw = currentCamera.yaw;
  let pitch = currentCamera.pitch;
  if (isRollingGlobe && (options.unocclude !== false || dot(unit(primaryPoint), directionOf(currentCamera)) < 0.92)) {
    const aim = allPoints.length > 1 && length(centroid) > 1e-5 ? centroid : primaryPoint;
    if (length(aim) > 1e-5) ({ yaw, pitch } = faceSpherePoint(aim, currentCamera));
  }

  let zoom = currentCamera.zoom;
  if (!options.preserveZoom) {
    const proj = createSpatialProjection({ target: asCameraPoint(centroid), yaw, pitch, zoom: 1 }, { width: 0, height: 0 }).point;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    const add = (p: WorldPoint, r = 0) => {
      const q = proj(asCameraPoint(p));
      left = Math.min(left, q.x - r); right = Math.max(right, q.x + r);
      top = Math.min(top, q.y - r); bottom = Math.max(bottom, q.y + r);
    };
    const nodeContextRadius = world.shape.spacing * (mode === 'sphere' ? 1.85 : 1.7);
    if (singleKind === 'node' || singleKind === 'edge') {
      // Nodes and ordinary edges share the exact same comfortable reading scale (centered on node / edge midpoint).
      for (const p of allPoints) add(p, nodeContextRadius);
    } else {
      for (const p of allPoints) add(p, world.shape.spacing * 0.75);
      for (const s of spheres) add(s.center, s.radius);
    }
    const spanW = Math.max(1, right - left);
    const spanH = Math.max(1, bottom - top);
    const fill = singleKind === 'group' ? 0.64 : (singleKind === 'node' || singleKind === 'edge') ? 0.54 : 0.74;
    const fitted = Math.min((viewport.width * fill) / spanW, (viewport.height * fill) / spanH);
    const maxZoom = (singleKind === 'node' || singleKind === 'edge') ? 2.4 : 2.0;
    const desired = options.preferredZoom ? Math.min(fitted * 1.25, Math.max(fitted * 0.7, options.preferredZoom)) : fitted;
    zoom = clamp(desired, 0.003, maxZoom);
  }

  let next: SpatialCamera = { target, yaw, pitch, zoom };
  if (options.anchorUV && !isRollingGlobe) {
    const u = clamp(options.anchorUV.u, 0.16, 0.84);
    const v = clamp(options.anchorUV.v, 0.16, 0.84);
    next = shiftSpatialCameraScreen(next, viewport.width * (u - 0.5), viewport.height * (v - 0.5));
  }
  return next;
}

/**
 * Compute a seamless cross-view camera when entering `layered` or `sphere`:
 * - 2D → layered: exact top-down (yaw=0, pitch=π/2), 1:1 world zoom, exact viewport center (zero jump!).
 * - ↔ sphere (and sphere → layered): keep overviewRatio steady (no big zoom shock!) and keep the
 *   viewport-center object (or selected object in sphere, unoccluded in 3D) steady in sight.
 */
export function transferToSpatialCamera(
  world: SpatialWorld,
  index: GranularityIndex,
  scene: GranularityProjection,
  frame: TransferFrame,
  fullWorldFit: SpatialCamera,
  viewport: { width: number; height: number },
  mode: SpatialMode,
): SpatialCamera {
  const carriedYaw = frame.yaw ?? DEFAULT_SPATIAL_CAMERA.yaw;
  const carriedPitch = frame.pitch ?? DEFAULT_SPATIAL_CAMERA.pitch;
  const overviewRatio = frame.overviewRatio ?? frame.zoomRatio ?? 1;
  if (world.nebula) {
    const pitch = frame.fromMode === 'sphere' || frame.fromMode === 'layered'
      ? clamp(carriedPitch, ...SPHERE_PITCH_BOUNDS)
      : DEFAULT_SPATIAL_CAMERA.pitch;
    const fitted = fitSpatialScene(world, scene, viewport.width, viewport.height, { yaw: carriedYaw, pitch });
    // Preserve relative user zoom & focus screen anchor when switching between Layered 3D & Sphere 3D Neighbors (P1-10).
    if (frame.scope === 'neighbors' && (frame.fromMode === 'layered' || frame.fromMode === 'sphere')
      && Number.isFinite(overviewRatio) && overviewRatio > 0 && Math.abs(overviewRatio - 1) > 1e-3) {
      const scaledZoom = clamp(fitted.zoom * clamp(overviewRatio, 0.35, 4.5), 0.001, 8);
      const scaledCam: SpatialCamera = { ...fitted, zoom: scaledZoom };
      const anchorId = frame.id ?? frame.centerId;
      const anchorPt = anchorId
        ? (spatialAnchor(world, anchorId) ?? resolveSpatialEndpoints(world, index, anchorId, scene).points[0])
        : undefined;
      if (anchorPt && Number.isFinite(frame.u) && Number.isFinite(frame.v)) {
        const proj = createSpatialProjection(scaledCam, viewport).point(asCameraPoint(anchorPt));
        const desiredX = clamp(frame.u, 0.08, 0.92) * viewport.width;
        const desiredY = clamp(frame.v, 0.08, 0.92) * viewport.height;
        return shiftSpatialCameraScreen(scaledCam, desiredX - proj.x, desiredY - proj.y);
      }
      return scaledCam;
    }
    return fitted;
  }

  // 1) 2D → layered: stay strictly top-down (yaw=0, pitch=π/2) at 1:1 zoom so screen pixels match 2D identically.
  if (frame.fromMode === '2d' && mode === 'layered') {
    const zoom = clamp(frame.worldZoom ?? fullWorldFit.zoom * overviewRatio, 0.003, 4);
    const anchorId = frame.id ?? frame.centerId;
    const anchorPoint = anchorId ? (spatialAnchor(world, anchorId) ?? resolveSpatialEndpoints(world, index, anchorId, scene).points[0]) : undefined;
    const deckHeight = anchorPoint?.z ?? 0;
    if (frame.worldCenter && (frame.scope !== 'neighbors' || !anchorPoint)) {
      return {
        target: { x: frame.worldCenter.x, y: deckHeight, z: frame.worldCenter.y },
        yaw: 0,
        pitch: Math.PI / 2,
        zoom,
      };
    }
    if (anchorPoint) {
      const target = asCameraPoint(anchorPoint);
      const u = clamp(frame.u, 0.08, 0.92), v = clamp(frame.v, 0.08, 0.92);
      return panSpatialCamera({ target, yaw: 0, pitch: Math.PI / 2, zoom }, viewport.width * (u - 0.5), viewport.height * (v - 0.5));
    }
    return fitSpatialScene(world, scene, viewport.width, viewport.height, { yaw: 0, pitch: Math.PI / 2 });
  }

  // 2) Cross-geometry transfer (↔ sphere, or sphere → layered):
  // Keep steady overviewRatio (no abrupt zoom shift) and keep the viewport center / selected object anchored.
  // The outgoing frame already substituted the nearest visible object when
  // a single selection was panned away. Its u/v belong to id, never centerId.
  const anchorId = frame.id ?? frame.ids?.[0] ?? frame.centerId;

  const anchorPoint = anchorId
    ? (spatialAnchor(world, anchorId) ?? resolveSpatialEndpoints(world, index, anchorId, scene).points[0])
    : undefined;

  // Entering the hollow globe from 2D / layered: keep the globe centered at `origin` with a clean
  // full-globe or moderately zoomed scale instead of inheriting 2D's 5-8x reading zoom ratio.
  if (mode === 'sphere' && world.shape.surface) {
    const homeOrient = faceSpherePoint(world.shape.surface.homeDirection, DEFAULT_SPATIAL_CAMERA);
    let yaw = frame.fromMode === '2d' ? homeOrient.yaw : carriedYaw;
    let pitch = frame.fromMode === '2d'
      ? homeOrient.pitch
      : Math.abs(carriedPitch - Math.PI / 2) < 0.08 ? homeOrient.pitch : carriedPitch;
    pitch = clamp(pitch, ...SPHERE_PITCH_BOUNDS);
    const zoom = frame.hasSelection
      ? clamp(fullWorldFit.zoom * Math.min(Math.max(overviewRatio, 1), 1.45), fullWorldFit.zoom * 0.92, fullWorldFit.zoom * 1.55)
      : fullWorldFit.zoom;
    if (anchorPoint && length(anchorPoint) > 1e-5) {
      const facing = faceSpherePoint(anchorPoint, { yaw, pitch });
      if (frame.scope === 'all' && frame.hasSelection && frame.allSelectedInView
        && anchorId && scene.nodeIds.has(anchorId) && !frame.ids?.length) {
        ({ yaw, pitch } = orientGlobeAt(anchorPoint, {
          x: viewport.width * (frame.u - .5) / zoom, y: viewport.height * (frame.v - .5) / zoom,
        }, facing, SPHERE_PITCH_BOUNDS));
      } else if (frame.fromMode === '2d' || frame.hasSelection || dot(unit(anchorPoint), directionOf({ yaw, pitch })) < 0.24) {
        ({ yaw, pitch } = facing);
      }
    }
    return { target: origin, yaw, pitch, zoom };
  }

  const carriedZoom = clamp(frame.readingZoom ?? fullWorldFit.zoom * overviewRatio, 0.003, 4);

  if (anchorPoint) {
    // When coming from sphere into layered, reset to an upright readable 3D angle so the deck
    // stack never lands upside-down or edge-on from an arbitrary sphere orbit.
    const yaw = frame.fromMode === 'sphere' && mode === 'layered' ? DEFAULT_SPATIAL_CAMERA.yaw : carriedYaw;
    const pitch = frame.fromMode === 'sphere' && mode === 'layered'
      ? DEFAULT_SPATIAL_CAMERA.pitch
      : carriedPitch;
    if (frame.fromMode === 'sphere' && frame.scope === 'all' && overviewRatio < READING_RATIO) {
      const camera = { ...fullWorldFit, zoom: carriedZoom };
      const project = createSpatialProjection(camera, viewport).point;
      let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
      for (const deck of world.shape.groups) {
        for (const corner of platformCorners(deck)) {
          const q = project(asCameraPoint(corner));
          x = Math.min(x, q.x); right = Math.max(right, q.x);
          y = Math.min(y, q.y); bottom = Math.max(bottom, q.y);
        }
      }
      if (Number.isFinite(x)) {
        const offset = transferOffset(project(asCameraPoint(anchorPoint)),
          { x, y, width: right - x, height: bottom - y }, viewport, frame);
        return shiftSpatialCameraScreen(camera, offset.x, offset.y);
      }
    }
    if (frame.scope !== 'selected' || frame.fromMode !== 'sphere' || frame.readingZoom !== undefined) {
      const u = clamp(frame.u, 0.12, 0.88), v = clamp(frame.v, 0.12, 0.88);
      return shiftSpatialCameraScreen({ target: asCameraPoint(anchorPoint), yaw, pitch, zoom: carriedZoom }, viewport.width * (u - 0.5), viewport.height * (v - 0.5));
    }
    return { target: asCameraPoint(anchorPoint), yaw, pitch, zoom: carriedZoom };
  }
  return fitSpatialScene(world, scene, viewport.width, viewport.height, { yaw: carriedYaw, pitch: carriedPitch });
}

/**
 * Compute a seamless 2D viewport when switching from `layered` or `sphere` to `2d`.
 */
export function transferToPlanarView(
  items: readonly { id: string; rect: Rect }[],
  primaryAnchor: Point | undefined,
  frame: TransferFrame | undefined,
  safeArea: Rect,
  fullPlanarFitZoom: number,
  currentView: CanvasViewport,
  planarBounds?: Rect,
): CanvasViewport | null {
  if (!frame) return null;
  const overviewRatio = frame.overviewRatio ?? frame.zoomRatio ?? 1;

  // 1) layered → 2D: 1:1 world zoom aligned to the exact layered viewport center.
  if (frame.fromMode === 'layered') {
    const zoom = clamp(frame.worldZoom ?? fullPlanarFitZoom * overviewRatio, 0.12, 3);
    const pin = frame.hasSelection && frame.allSelectedInView && !frame.ids?.length;
    if (frame.worldCenter && (!primaryAnchor || (!pin && frame.scope !== 'neighbors' && zoom === frame.worldZoom))) {
      return {
        zoom,
        x: safeArea.x + safeArea.width / 2 - frame.worldCenter.x * zoom,
        y: safeArea.y + safeArea.height / 2 - frame.worldCenter.y * zoom,
      };
    }
    if (primaryAnchor) {
      const u = clamp(frame.u, 0.08, 0.92), v = clamp(frame.v, 0.08, 0.92);
      return {
        zoom,
        x: safeArea.x + u * safeArea.width - primaryAnchor.x * zoom,
        y: safeArea.y + v * safeArea.height - primaryAnchor.y * zoom,
      };
    }
  }

  // 2) sphere → 2D: apply the same overview vs reading policy as the deck stack.
  const carriedZoom = clamp(frame.readingZoom ?? fullPlanarFitZoom * overviewRatio, 0.12, 3);
  const pt = primaryAnchor ?? (items.length ? { x: items[0].rect.x + items[0].rect.width / 2, y: items[0].rect.y + items[0].rect.height / 2 } : undefined);
  if (pt) {
    if (frame.scope === 'all' && planarBounds) {
      const offset = transferOffset({ x: pt.x * carriedZoom, y: pt.y * carriedZoom }, {
        x: planarBounds.x * carriedZoom, y: planarBounds.y * carriedZoom,
        width: planarBounds.width * carriedZoom, height: planarBounds.height * carriedZoom,
      }, safeArea, frame);
      return { zoom: carriedZoom, x: safeArea.x + offset.x, y: safeArea.y + offset.y };
    }
    const pin = frame.scope === 'neighbors' || frame.readingZoom !== undefined;
    const u = pin ? clamp(frame.u, 0.08, 0.92) : 0.5;
    const v = pin ? clamp(frame.v, 0.08, 0.92) : 0.5;
    return {
      zoom: carriedZoom,
      x: safeArea.x + u * safeArea.width - pt.x * carriedZoom,
      y: safeArea.y + v * safeArea.height - pt.y * carriedZoom,
    };
  }
  return currentView;
}

export function isSpatialTargetsComfortable(
  world: SpatialWorld,
  index: GranularityIndex,
  ids: readonly string[],
  camera: SpatialCamera,
  viewport: { width: number; height: number },
  offset: { left: number; top: number },
  safeArea: Rect,
  scene?: GranularityProjection,
): boolean {
  const points = ids.flatMap(id => resolveSpatialEndpoints(world, index, id, scene).points);
  if (!points.length) return true;
  const proj = createSpatialProjection(camera, viewport).point;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of points) {
    const q = proj(asCameraPoint(p));
    const sx = q.x + offset.left, sy = q.y + offset.top;
    minX = Math.min(minX, sx); maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
  }
  const inside = minX >= safeArea.x + 12 && maxX <= safeArea.x + safeArea.width - 12
    && minY >= safeArea.y + 12 && maxY <= safeArea.y + safeArea.height - 12;
  if (!inside) return false;
  // Require reasonable closeness (spacing projects to at least ~24px)
  return world.shape.spacing * camera.zoom >= 22;
}

/** Cluster off-screen targets by direction and place clickable arrows neatly on safe-area edges. */
export function computeOffscreenArrows(
  targets: readonly OffscreenTarget[],
  safeArea: Rect,
  margin = 24,
): OffscreenArrowCluster[] {
  const cx = safeArea.x + safeArea.width / 2;
  const cy = safeArea.y + safeArea.height / 2;
  const offscreen = targets
    .filter(t => Number.isFinite(t.screen.x) && Number.isFinite(t.screen.y) && !pointInRect(t.screen, safeArea, 6))
    .map(t => ({ ...t, angle: Math.atan2(t.screen.y - cy, t.screen.x - cx) }))
    .sort((a, b) => a.angle - b.angle);

  if (!offscreen.length) return [];

  const threshold = 0.36; // ~20.6 deg angular sector clustering
  const groups: Array<typeof offscreen> = [];
  for (const item of offscreen) {
    const last = groups.at(-1);
    if (last && Math.abs(shortestAngleDelta(last[last.length - 1].angle, item.angle)) <= threshold) {
      last.push(item);
    } else {
      groups.push([item]);
    }
  }
  // Handle wrap-around across -π / +π.
  if (groups.length > 1) {
    const first = groups[0], last = groups[groups.length - 1];
    if (Math.abs(shortestAngleDelta(last[last.length - 1].angle, first[0].angle)) <= threshold) {
      first.unshift(...last);
      groups.pop();
    }
  }

  const halfW = Math.max(20, safeArea.width / 2 - margin);
  const halfH = Math.max(20, safeArea.height / 2 - margin);

  return groups.map(group => {
    let ux = 0, uy = 0;
    for (const item of group) { ux += Math.cos(item.angle); uy += Math.sin(item.angle); }
    const len = Math.hypot(ux, uy) || 1;
    ux /= len; uy /= len;
    const tx = Math.abs(ux) > 1e-5 ? halfW / Math.abs(ux) : Infinity;
    const ty = Math.abs(uy) > 1e-5 ? halfH / Math.abs(uy) : Infinity;
    const dist = Math.min(tx, ty);
    const x = cx + ux * dist;
    const y = cy + uy * dist;
    const edge: OffscreenArrowCluster['edge'] = tx < ty ? (ux < 0 ? 'left' : 'right') : (uy < 0 ? 'top' : 'bottom');
    const ids = group.map(item => item.id);
    const names = group.map(item => item.name);
    return {
      key: ids.join(','),
      ids,
      names,
      count: ids.length,
      x,
      y,
      angleDeg: Math.atan2(uy, ux) * (180 / Math.PI),
      edge,
    };
  });
}
