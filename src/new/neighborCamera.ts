import { createSpatialProjection, SPHERE_PITCH_BOUNDS, type SpatialCamera, type SpatialPoint } from './spatialProjection.ts';

type Orientation = Pick<SpatialCamera, 'yaw' | 'pitch'>;
type FitCamera = (orientation: Orientation) => SpatialCamera;

// Clearance in CSS pixels for a node, its focus ring and the start of its label.
// Only test the clicked node (both endpoints for a link) against its neighbors.
// This keeps the cost linear in the size of the new neighborhood.
function obstruction(camera: SpatialCamera, points: readonly SpatialPoint[], focus: readonly SpatialPoint[]) {
  const { point } = createSpatialProjection(camera, { width: 0, height: 0 });
  let cost = 0;
  for (const anchor of focus) {
    const at = point(anchor);
    for (const other of points) {
      if (other === anchor) continue;
      const p = point(other);
      const d2 = ((p.x - at.x) / 54) ** 2 + ((p.y - at.y) / 32) ** 2;
      if (d2 < 1) cost += (1 - d2) ** 2;
    }
  }
  return cost;
}

/** Fit first, then try small angle changes only when the focus is crowded. */
export function fitNeighborCamera(
  current: Orientation,
  mode: 'sphere' | 'layered',
  points: ReadonlyMap<string, SpatialPoint>,
  focusIds: readonly string[],
  fit: FitCamera,
  keepOrientation: boolean,
): SpatialCamera {
  const base = fit(current);
  if (keepOrientation || points.size < 2) return base;
  const focus = focusIds.map(id => points.get(id)).filter((p): p is SpatialPoint => !!p);
  const visible = [...points.values()];
  const baseline = obstruction(base, visible, focus);
  if (baseline < 0.08) return base;

  const [minPitch, maxPitch] = mode === 'sphere' ? SPHERE_PITCH_BOUNDS : [0.14, Math.PI / 2];
  let best = base, bestCost = baseline;
  for (const degrees of [7, 14]) {
    const step = degrees * Math.PI / 180;
    for (const [dy, dp] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
      const pitch = current.pitch + dp;
      if (pitch < minPitch || pitch > maxPitch) continue;
      const candidate = fit({ yaw: current.yaw + dy, pitch });
      // Avoid trading a local collision for a large reduction in reading scale.
      if (candidate.zoom < base.zoom * 0.85) continue;
      const cost = obstruction(candidate, visible, focus);
      if (cost < bestCost) { best = candidate; bestCost = cost; }
    }
    if (bestCost < baseline * 0.35) break;
  }
  return bestCost < baseline * 0.65 ? best : base;
}
