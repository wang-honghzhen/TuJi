import type { Point, Rect } from '../v3/types';
import { clamp, pointInRect } from './canvasFraming';

export interface JumpTargetDetails {
  targetSubgraphPath?: string;
  targetKind: 'node' | 'subgraph';
  accentColor: string;
}

export interface JumpableEdge {
  edgeId: string;
  sourceId: string;
  targetId: string;
  sourceName: string;
  targetName: string;
  sourceDetails?: JumpTargetDetails;
  targetDetails?: JumpTargetDetails;
  edgeLabel?: string;
  /** Polyline points in viewport screen pixels. */
  screenPoints: readonly Point[];
  isSelected?: (id: string) => boolean;
  isSelectedScope?: boolean;
}

export interface EdgeJumpArrow extends JumpTargetDetails {
  key: string;
  edgeId: string;
  /** All deduplicated edge IDs sharing this arrow/card entry (for full hover highlight). */
  edgeIds: string[];
  targetId: string;
  targetName: string;
  willAddToSelection: boolean;
  x: number;
  y: number;
  angleDeg: number;
  edgeLabel?: string;
}

type EdgeSide = 'left' | 'right' | 'top' | 'bottom';
export interface EdgeJumpCard {
  key: string;
  side: EdgeSide;
  x: number;
  y: number;
  width: number;
  items: EdgeJumpArrow[];
}

const defaultTarget: JumpTargetDetails = { targetKind: 'node', accentColor: '#8ca3cf' };

function jumpTarget(edge: JumpableEdge, towardTarget: boolean) {
  const targetId = towardTarget ? edge.targetId : edge.sourceId;
  return {
    ...(towardTarget ? edge.targetDetails : edge.sourceDetails) ?? defaultTarget,
    key: `${edge.edgeId}:${towardTarget ? 'dst' : 'src'}:${targetId}`,
    edgeId: edge.edgeId,
    edgeIds: [edge.edgeId],
    targetId,
    targetName: towardTarget ? edge.targetName : edge.sourceName,
    edgeLabel: edge.edgeLabel,
    willAddToSelection: Boolean(edge.isSelectedScope && edge.isSelected && !edge.isSelected(targetId)),
  };
}

/** Sample 2D cubic Bezier route segments into world-space polyline points (view-invariant). */
export function samplePlanarRouteWorld(
  segments: readonly [Point, Point, Point, Point][],
  stepsPerSegment = 6,
): Point[] {
  const pts: Point[] = [];
  for (let s = 0; s < segments.length; s++) {
    const [p0, p1, p2, p3] = segments[s];
    const startIdx = s === 0 ? 0 : 1;
    for (let i = startIdx; i <= stepsPerSegment; i++) {
      const t = i / stepsPerSegment;
      const mt = 1 - t;
      pts.push({
        x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
        y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y,
      });
    }
  }
  return pts;
}

/** Sample 2D cubic Bezier route segments into viewport screen-space polyline points. */
export function samplePlanarRouteScreen(
  segments: readonly [Point, Point, Point, Point][],
  view: { x: number; y: number; zoom: number },
  stepsPerSegment = 6,
): Point[] {
  return samplePlanarRouteWorld(segments, stepsPerSegment).map(p => ({ x: view.x + p.x * view.zoom, y: view.y + p.y * view.zoom }));
}

function cumulativeLengths(pts: readonly Point[]): number[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  return cum;
}

function samplePolylineAt(pts: readonly Point[], cum: readonly number[], dist: number): { x: number; y: number; dx: number; dy: number } {
  const total = cum[cum.length - 1] || 0;
  const d = clamp(dist, 0, total);
  let i = 1;
  while (i < cum.length - 1 && cum[i] < d) i++;
  const segLen = cum[i] - cum[i - 1];
  const a = pts[i - 1], b = pts[i];
  const t = segLen > 1e-6 ? (d - cum[i - 1]) / segLen : 0;
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  return {
    x: a.x + dx * t,
    y: a.y + dy * t,
    dx: dx / len,
    dy: dy / len,
  };
}

/** Clip a segment a->b against an axis-aligned rectangle using Liang-Barsky, returning [t0, t1] inside rect or null. */
function clipSegmentToRect(a: Point, b: Point, r: Rect): [number, number] | null {
  const dx = b.x - a.x, dy = b.y - a.y;
  let t0 = 0, t1 = 1;
  const checks: [number, number][] = [
    [-dx, a.x - r.x],
    [dx, r.x + r.width - a.x],
    [-dy, a.y - r.y],
    [dy, r.y + r.height - a.y],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-8) {
      if (q < 0) return null;
    } else {
      const ratio = q / p;
      if (p < 0) {
        if (ratio > t1) return null;
        if (ratio > t0) t0 = ratio;
      } else {
        if (ratio < t0) return null;
        if (ratio < t1) t1 = ratio;
      }
    }
  }
  return t0 <= t1 ? [t0, t1] : null;
}

/** Find the first and last arc-length distances where the polyline passes through `rect`. */
function visibleArcSpan(pts: readonly Point[], cum: readonly number[], rect: Rect): { first: number; last: number } | null {
  let first = Infinity;
  let last = -Infinity;
  for (let i = 1; i < pts.length; i++) {
    const clip = clipSegmentToRect(pts[i - 1], pts[i], rect);
    if (!clip) continue;
    const segLen = cum[i] - cum[i - 1];
    const d0 = cum[i - 1] + clip[0] * segLen;
    const d1 = cum[i - 1] + clip[1] * segLen;
    if (d0 < first) first = d0;
    if (d1 > last) last = d1;
  }
  return Number.isFinite(first) && last > first + 1 ? { first, last } : null;
}

/** Follow the actual route to the boundary and merge nearby destinations on
 * each side. Positions are screen coordinates and never alter the 2D model. */
export function computeEdgeJumpCards(edges: readonly JumpableEdge[], safeArea: Rect): EdgeJumpCard[] {
  const exits = new Map<EdgeSide, Map<string, EdgeJumpArrow>>();
  const sides: EdgeSide[] = ['left', 'right', 'top', 'bottom'];
  for (const edge of edges) {
    const points = edge.screenPoints;
    if (points.length < 2) continue;
    for (const towardTarget of [true, false]) {
      const target = jumpTarget(edge, towardTarget);
      const terminal = points[towardTarget ? points.length - 1 : 0];
      if (!target.targetId || pointInRect(terminal, safeArea, -3)) continue;
      // Search from the hidden end so a route that crosses the viewport
      // more than once still points toward the actual destination.
      for (let i = 1; i < points.length; i++) {
        const a = towardTarget ? points[points.length - 1 - i] : points[i];
        const b = towardTarget ? points[points.length - i] : points[i - 1];
        const hit = clipSegmentToRect(a, b, safeArea);
        if (!hit) continue;
        const t = hit[1], dx = b.x - a.x, dy = b.y - a.y;
        const x = a.x + dx * t, y = a.y + dy * t;
        const distances = [Math.abs(x - safeArea.x), Math.abs(x - safeArea.x - safeArea.width),
          Math.abs(y - safeArea.y), Math.abs(y - safeArea.y - safeArea.height)];
        const side = sides[distances.indexOf(Math.min(...distances))];
        let targets = exits.get(side);
        if (!targets) exits.set(side, targets = new Map());
        const existing = targets.get(target.targetId);
        if (!existing) {
          targets.set(target.targetId, {
            ...target, x, y, angleDeg: Math.atan2(dy, dx) * 180 / Math.PI,
          });
        } else if (!existing.edgeIds.includes(edge.edgeId)) {
          existing.edgeIds.push(edge.edgeId);
        }
        break;
      }
    }
  }
  const cards: EdgeJumpCard[] = [];
  for (const [side, targets] of exits) {
    const vertical = side === 'left' || side === 'right';
    const along = (target: EdgeJumpArrow) => vertical ? target.y : target.x;
    const sorted = [...targets.values()].sort((a, b) => along(a) - along(b) || a.targetId.localeCompare(b.targetId));
    const batches: EdgeJumpArrow[][] = [];
    for (const target of sorted) {
      const previous = batches.at(-1);
      if (previous && along(target) - along(previous.at(-1)!) <= 42) previous.push(target);
      else batches.push([target]);
    }
    const lanes: number[] = [];
    for (const items of batches) {
      const first = items[0];
      const position = (along(first) + along(items.at(-1)!)) / 2;
      const primaryLen = items.length > 1 ? first.targetName.length + 6 : first.targetName.length;
      const subLen = items.length === 1 ? Math.min(20, first.targetSubgraphPath?.length ?? 0) : 0;
      const width = Math.min(242, Math.max(126, Math.max(primaryLen * 10, subLen * 8.5) + 42),
        safeArea.width - 12);
      let x: number, y: number;
      if (vertical) {
        x = side === 'left' ? safeArea.x + width / 2 + 6 : safeArea.x + safeArea.width - width / 2 - 6;
        y = clamp(position, safeArea.y + 34, safeArea.y + safeArea.height - 34);
      } else {
        x = clamp(position, safeArea.x + width / 2 + 6, safeArea.x + safeArea.width - width / 2 - 6);
        const offset = x - width / 2 - 8;
        const free = lanes.findIndex(end => end <= offset);
        const lane = free < 0 ? lanes.length : free;
        lanes[lane] = x + width / 2;
        const inset = 22 + lane * 44;
        y = side === 'top' ? safeArea.y + inset : safeArea.y + safeArea.height - inset;
      }
      cards.push({ key: JSON.stringify([side, ...items.map(item => item.targetId).sort()]), side, x, y, width, items });
    }
  }
  return cards;
}

/**
 * Compute clickable jump arrows along long edges or edges with off-screen endpoints.
 * Used exclusively in `neighbors` and `selected` scopes so normal full-canvas view stays uncluttered.
 */
export function computeEdgeJumpArrows(
  edges: readonly JumpableEdge[],
  safeArea: Rect,
  options: { longThresholdPx?: number; minSpacingPx?: number } = {},
): EdgeJumpArrow[] {
  // Off-screen endpoints always get a jump arrow; fully on-screen edges only get one when spanning most of the viewport.
  const longThreshold = options.longThresholdPx ?? Math.max(680, Math.min(safeArea.width, safeArea.height) * 0.78);
  const minSpacing = options.minSpacingPx ?? 24;
  const insetRect: Rect = {
    x: safeArea.x + 18,
    y: safeArea.y + 18,
    width: Math.max(40, safeArea.width - 36),
    height: Math.max(40, safeArea.height - 36),
  };

  const placed: EdgeJumpArrow[] = [];
  const tooClose = (x: number, y: number) => placed.some(p => Math.hypot(p.x - x, p.y - y) < minSpacing);

  const tryPlace = (
    edge: JumpableEdge,
    pts: readonly Point[],
    cum: readonly number[],
    baseDist: number,
    minDist: number,
    maxDist: number,
    towardTarget: boolean,
  ) => {
    if (maxDist <= minDist) return;
    const offsets = [0, 26, -26, 52, -52];
    for (const delta of offsets) {
      const d = clamp(baseDist + delta, minDist, maxDist);
      const sample = samplePolylineAt(pts, cum, d);
      if (!pointInRect(sample, insetRect, 0)) continue;
      if (tooClose(sample.x, sample.y)) continue;
      placed.push({
        ...jumpTarget(edge, towardTarget),
        x: sample.x,
        y: sample.y,
        angleDeg: Math.atan2(sample.dy, sample.dx) * (180 / Math.PI),
      });
      return;
    }
  };

  for (const edge of edges) {
    const pts = edge.screenPoints;
    if (pts.length < 2) continue;
    const cum = cumulativeLengths(pts);
    const total = cum[cum.length - 1];
    if (total < 140) continue;

    const srcIn = pointInRect(pts[0], safeArea, 10);
    const dstIn = pointInRect(pts[pts.length - 1], safeArea, 10);
    if (srcIn && dstIn && total < longThreshold) continue;

    const span = visibleArcSpan(pts, cum, insetRect);
    if (!span) continue;

    // Direction 1: jump toward targetId (along forward polyline pts[0] -> pts[last])
    if (edge.targetId && (!dstIn || total >= longThreshold)) {
      const baseDist = !dstIn
        ? srcIn
          ? Math.min(span.last - 16, Math.max(76, Math.min(185, span.last * 0.62)))
          : span.last - 18
        : Math.min(total * 0.24, 92);
      const minD = srcIn ? 54 : span.first + 14;
      const maxD = dstIn ? Math.min(total - 54, total * 0.44) : Math.max(minD + 1, span.last - 8);
      tryPlace(edge, pts, cum, baseDist, minD, maxD, true);
    }

    // Direction 2: jump toward sourceId (along reversed polyline pts[last] -> pts[0])
    if (edge.sourceId && (!srcIn || total >= longThreshold)) {
      const revPts = pts.slice().reverse();
      const revCum = cumulativeLengths(revPts);
      const revSpan = visibleArcSpan(revPts, revCum, insetRect);
      if (revSpan) {
        const baseDist = !srcIn
          ? dstIn
            ? Math.min(revSpan.last - 16, Math.max(76, Math.min(185, revSpan.last * 0.62)))
            : revSpan.last - 18
          : Math.min(total * 0.24, 92);
        const minD = dstIn ? 54 : revSpan.first + 14;
        const maxD = srcIn ? Math.min(total - 54, total * 0.44) : Math.max(minD + 1, revSpan.last - 8);
        tryPlace(edge, revPts, revCum, baseDist, minD, maxD, false);
      }
    }
  }

  return placed;
}
