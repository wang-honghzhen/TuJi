import type { ProjectedPoint } from '../spatialProjection';
import type { WorldPoint } from './layout.mjs';
import type { SphericalGroupFrame } from './sphericalSurface.mjs';

export interface CurvedFrameRenderItem {
  id: string;
  tier: number;
  color: string;
  strokePath: string;
  strokeWidth: number;
  strokeAlpha: number;
  dashed: boolean;
  fillPath?: string;
  fillAlpha: number;
  emphasized: boolean;
}

export interface CurvedFrameMotionBatch {
  key: string;
  color: string;
  width: number;
  alpha: number;
  dashed: boolean;
  paths: string[];
}

export interface CurvedFrameInkResult {
  restItems: CurvedFrameRenderItem[];
  motionBatches: CurvedFrameMotionBatch[];
}

const clamp01 = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Convert projected vertices to a smooth Centripetal-like Catmull-Rom SVG Cubic Bezier (`C`) path. */
export function smoothCurveSvg(pts: readonly { x: number; y: number }[], closed: boolean): string {
  const n = pts.length;
  if (n < 2) return '';
  if (n === 2) return `M${round1(pts[0].x)},${round1(pts[0].y)} L${round1(pts[1].x)},${round1(pts[1].y)}`;
  const at = (i: number) => closed ? pts[(i + n) % n] : pts[Math.max(0, Math.min(n - 1, i))];
  const segCount = closed ? n : n - 1;
  let out = `M${round1(pts[0].x)},${round1(pts[0].y)}`;
  const tension = 1 / 6;
  for (let i = 0; i < segCount; i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    const c1x = p1.x + (p2.x - p0.x) * tension;
    const c1y = p1.y + (p2.y - p0.y) * tension;
    const c2x = p2.x - (p3.x - p1.x) * tension;
    const c2y = p2.y - (p3.y - p1.y) * tension;
    out += ` C${round1(c1x)},${round1(c1y)} ${round1(c2x)},${round1(c2y)} ${round1(p2.x)},${round1(p2.y)}`;
  }
  return closed ? out + ' Z' : out;
}

/**
 * Clip a closed 3D spherical perimeter loop against the front hemisphere (`dot(p/R, viewDir) >= 0`).
 * Returns `{ closed: true }` when every sampled vertex lies on the front hemisphere, eliminating
 * any open-seam gap near the limb threshold.
 */
function clipLoopFrontHemisphere(
  pts: readonly WorldPoint[],
  radius: number,
  viewDir: WorldPoint,
): { closed: boolean; runs: WorldPoint[][] } {
  const n = pts.length;
  if (n < 2) return { closed: false, runs: [] };
  const invR = 1 / Math.max(1e-6, radius);
  const eps = -0.002;
  const depths = new Float64Array(n);
  let anyFront = false;
  let allFront = true;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const d = (p.x * viewDir.x + p.y * viewDir.y + p.z * viewDir.z) * invR;
    depths[i] = d;
    if (d >= eps) anyFront = true;
    else allFront = false;
  }
  if (!anyFront) return { closed: false, runs: [] };
  if (allFront) return { closed: true, runs: [[...pts]] };

  const crossPoint = (a: WorldPoint, dA: number, b: WorldPoint, dB: number): WorldPoint => {
    const t = dA / (dA - dB);
    const mx = a.x + (b.x - a.x) * t;
    const my = a.y + (b.y - a.y) * t;
    const mz = a.z + (b.z - a.z) * t;
    const l = Math.hypot(mx, my, mz);
    if (l < 1e-6) return a;
    const s = radius / l;
    return { x: mx * s, y: my * s, z: mz * s };
  };

  // Start walking right after a back vertex so a front run doesn't wrap around index 0.
  let startIdx = 0;
  for (let i = 0; i < n; i++) {
    if (depths[i] < eps) {
      startIdx = (i + 1) % n;
      break;
    }
  }

  const runs: WorldPoint[][] = [];
  let current: WorldPoint[] | null = null;
  for (let step = 0; step < n; step++) {
    const i = (startIdx + step) % n;
    const j = (i + 1) % n;
    const a = pts[i], b = pts[j];
    const dA = depths[i], dB = depths[j];
    const inA = dA >= eps;
    const inB = dB >= eps;

    if (inA && inB) {
      if (!current) {
        current = [a, b];
      } else {
        current.push(b);
      }
    } else if (inA && !inB) {
      const m = crossPoint(a, dA, b, dB);
      if (!current) current = [a, m];
      else current.push(m);
      if (current.length >= 2) runs.push(current);
      current = null;
    } else if (!inA && inB) {
      const m = crossPoint(a, dA, b, dB);
      current = [m, b];
    }
  }
  if (current && current.length >= 2) runs.push(current);
  return { closed: false, runs };
}

export function projectSphericalFrames(params: {
  frames: readonly SphericalGroupFrame[];
  radius: number;
  viewDir: WorldPoint;
  project: (p: WorldPoint) => ProjectedPoint;
  zoom: number;
  viewport: { width: number; height: number };
  openGroups: ReadonlySet<string>;
  primaryChapters: ReadonlyMap<string, string>;
  soleWrapperId?: string;
  layoutKind: 'patches' | 'cap';
  groupColor: (id: string) => string;
  focusIds: ReadonlySet<string>;
  relatedGroups: ReadonlySet<string>;
  dimmedGroups: ReadonlySet<string>;
  hovered: string | null;
  aiTargets?: ReadonlySet<string>;
  simpleInk: boolean;
  lightGrid: boolean;
}): CurvedFrameInkResult {
  const {
    frames, radius, viewDir, project, zoom, viewport, openGroups, primaryChapters,
    soleWrapperId, layoutKind, groupColor, focusIds, relatedGroups, dimmedGroups,
    hovered, aiTargets, simpleInk, lightGrid,
  } = params;

  const restItems: CurvedFrameRenderItem[] = [];
  const batchMap = new Map<string, CurvedFrameMotionBatch>();
  const baseDepth = layoutKind === 'patches' ? (soleWrapperId ? 2 : 1) : 1;

  for (const frame of frames) {
    if (!openGroups.has(frame.id)) continue;
    if (layoutKind === 'patches' && frame.id === soleWrapperId) continue;

    // 1) Instant O(1) spherical-cap backface rejection before projecting any vertex.
    const centerDot =
      frame.capDir.x * viewDir.x +
      frame.capDir.y * viewDir.y +
      frame.capDir.z * viewDir.z;
    if (centerDot < -frame.capSin - 0.015) continue;

    const tier = primaryChapters.has(frame.id)
      ? 1
      : Math.max(1, Math.min(3, frame.depth - baseDepth + 1));

    const emphasized =
      focusIds.has(frame.id) ||
      hovered === frame.id ||
      Boolean(aiTargets?.has(frame.id));
    const related = !emphasized && relatedGroups.has(frame.id);
    const dimmed = !emphasized && !related && dimmedGroups.has(frame.id);

    // 2) Screen-space LOD: hide tiny nested inner frames when zoomed out; reveal on zoom or focus.
    if (!emphasized && !related && tier >= 2) {
      const estPx = frame.shortSpan * radius * zoom * Math.max(0.28, centerDot);
      if (tier === 2 && estPx < (simpleInk ? 36 : 24)) continue;
      if (tier >= 3 && estPx < (simpleInk ? 52 : 36)) continue;
    }

    const pts = simpleInk ? frame.lowPoints : frame.highPoints;
    const fullFront = centerDot > frame.capSin + 0.025;
    let strokePath = '';
    let fillPath: string | undefined;
    let fillAlpha = 0;

    if (fullFront) {
      const projected = pts.map(project);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of projected) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      if (viewport.width && (maxX < -80 || minX > viewport.width + 80 || maxY < -40 || minY > viewport.height + 40)) {
        continue;
      }
      // Keep cubic Bezier (`C`) on the 20-vertex `lowPoints` during motion: <0.02px radial error
      // (visually identical to a true circle) while preserving full `motionBatches` DOM batching.
      strokePath = smoothCurveSvg(projected, true);
      if (!simpleInk && (tier <= 2 || emphasized)) {
        const limbFade = clamp01((centerDot - frame.capSin - 0.025) / 0.22);
        let baseFill = 0;
        if (tier === 1) {
          baseFill = emphasized ? (lightGrid ? 0.115 : 0.105)
            : related ? (lightGrid ? 0.072 : 0.064)
            : dimmed ? 0.014
            : (lightGrid ? 0.052 : 0.046);
        } else if (tier === 2) {
          baseFill = emphasized ? (lightGrid ? 0.09 : 0.082)
            : related ? (lightGrid ? 0.052 : 0.046)
            : dimmed ? 0.01
            : (lightGrid ? 0.032 : 0.026);
        } else if (emphasized) {
          baseFill = lightGrid ? 0.072 : 0.065;
        }
        fillAlpha = baseFill * limbFade;
        if (fillAlpha > 0.004) fillPath = strokePath;
      }
    } else {
      // Straddling the sphere limb: clip to front hemisphere; if all vertices remain strictly front,
      // close the loop seamlessly (`closed = true`) so no 3–4px seam ever opens near the horizon.
      const clipped = clipLoopFrontHemisphere(pts, radius, viewDir);
      if (!clipped.runs.length) continue;
      const parts: string[] = [];
      let anyVisible = false;
      for (const run of clipped.runs) {
        const projected = run.map(project);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of projected) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        if (viewport.width && (maxX < -80 || minX > viewport.width + 80 || maxY < -40 || minY > viewport.height + 40)) {
          continue;
        }
        anyVisible = true;
        parts.push(smoothCurveSvg(projected, clipped.closed));
      }
      if (!anyVisible || !parts.length) continue;
      strokePath = parts.join(' ');
    }

    if (!strokePath) continue;

    const color = groupColor(frame.id);
    const front = clamp01((centerDot + 0.12) / 0.62);
    const dashed = tier >= 3;

    let strokeWidth: number;
    let strokeAlpha: number;
    if (tier === 1) {
      strokeWidth = emphasized ? 2.35 : related ? 2.0 : 1.75;
      strokeAlpha = emphasized ? 0.98 : related ? 0.84 : dimmed ? 0.22 : (lightGrid ? 0.56 : 0.46) + 0.30 * front;
    } else if (tier === 2) {
      strokeWidth = emphasized ? 1.85 : related ? 1.45 : 1.2;
      strokeAlpha = emphasized ? 0.94 : related ? 0.72 : dimmed ? 0.16 : (lightGrid ? 0.38 : 0.30) + 0.28 * front;
    } else {
      strokeWidth = emphasized ? 1.55 : 1.0;
      strokeAlpha = emphasized ? 0.88 : related ? 0.62 : dimmed ? 0.12 : (lightGrid ? 0.28 : 0.24) + 0.24 * front;
    }

    if (simpleInk) {
      // Motion batching: fixed <= 38 buckets (<=9 colors × 2 widths × 2 alpha levels + focus).
      const widthBucket = emphasized ? 2.2 : tier === 1 ? 1.75 : 1.15;
      const alphaBucket = emphasized ? 0.94 : strokeAlpha >= 0.58 ? 0.72 : 0.38;
      const batchKey = `${color}|${widthBucket}|${alphaBucket}`;
      let bucket = batchMap.get(batchKey);
      if (!bucket) {
        bucket = { key: batchKey, color, width: widthBucket, alpha: alphaBucket, dashed: false, paths: [] };
        batchMap.set(batchKey, bucket);
      }
      bucket.paths.push(strokePath);
    } else {
      restItems.push({
        id: frame.id,
        tier,
        color,
        strokePath,
        strokeWidth,
        strokeAlpha: Math.min(1, strokeAlpha),
        dashed,
        fillPath,
        fillAlpha,
        emphasized,
      });
    }
  }

  return { restItems, motionBatches: [...batchMap.values()] };
}
