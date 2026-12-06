import type { WorldPoint } from './layout.mjs';

export const origin: WorldPoint = { x: 0, y: 0, z: 0 };
export const add = (a: WorldPoint, b: WorldPoint): WorldPoint => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const subtract = (a: WorldPoint, b: WorldPoint): WorldPoint => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const scale = (p: WorldPoint, factor: number): WorldPoint => ({ x: p.x * factor, y: p.y * factor, z: p.z * factor });
export const dot = (a: WorldPoint, b: WorldPoint) => a.x * b.x + a.y * b.y + a.z * b.z;
export const length = (p: WorldPoint) => Math.hypot(p.x, p.y, p.z);
export const unit = (p: WorldPoint): WorldPoint => scale(p, 1 / (length(p) || 1));
export const mix = (a: WorldPoint, b: WorldPoint, fraction: number) => add(scale(a, 1 - fraction), scale(b, fraction));
export const cross = (a: WorldPoint, b: WorldPoint): WorldPoint => ({
  x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x,
});

export function perpendicular(direction: WorldPoint): WorldPoint {
  const axis = Math.abs(direction.z) < 0.8 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  return unit(cross(direction, axis));
}
