import type { Point, Rect } from '../v3/types';

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));
export const READING_RATIO = 1.65;

/** Return the smallest move towards the old screen position that still fits
 * the overview. Gradually release that constraint as the reader zooms in. */
export function transferOffset(
  at: Point, bounds: Rect, viewport: Pick<Rect, 'width' | 'height'>,
  frame: { u: number; v: number; overviewRatio?: number },
): Point {
  const t = clamp(((frame.overviewRatio ?? 1) - 1) / (READING_RATIO - 1), 0, 1);
  const local = t * t * (3 - 2 * t);
  function axis(position: number, start: number, span: number, size: number, fraction: number, inset: number) {
    const desired = clamp(fraction, .12, .88) * size - position;
    // The planar minimum zoom can make an entire large graph impossible to fit.
    const center = (size - span) / 2 - start;
    const slack = Math.max(0, (size - span) / 2 - size * inset);
    const overview = clamp(desired, center - slack, center + slack);
    return clamp(overview + (desired - overview) * local, size * .07 - position, size * .93 - position);
  }
  return {
    x: axis(at.x, bounds.x, bounds.width, viewport.width, frame.u, .07),
    y: axis(at.y, bounds.y, bounds.height, viewport.height, frame.v, .09),
  };
}

/** Keep the globe centered. Rotate the front hemisphere under a screen point
 * instead of translating the sphere or pointing its pole at the reader. */
export function orientGlobeAt(
  p: { x: number; y: number; z: number }, shift: Point,
  facing: { yaw: number; pitch: number }, pitchLimits: readonly [number, number],
) {
  const radius = Math.hypot(p.x, p.y, p.z);
  if (radius < 1e-6) return facing;
  const factor = Math.min(1, .68 * radius / Math.max(1e-6, Math.hypot(shift.x, shift.y)));
  const horizontal = Math.hypot(p.x, p.y);
  const turn = Math.asin(clamp(shift.x * factor / Math.max(1e-6, horizontal), -.72, .72));
  const along = horizontal * Math.cos(turn);
  const tilt = Math.asin(clamp(shift.y * factor / Math.hypot(along, p.z), -.72, .72));
  return {
    yaw: facing.yaw - turn,
    pitch: clamp(Math.atan2(p.z, along) + tilt, ...pitchLimits),
  };
}
