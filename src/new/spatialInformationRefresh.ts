import type { SpatialCamera } from './spatialProjection';

interface RefreshClock {
  anchor: SpatialCamera;
  refreshedAt: number;
  significantPose: SpatialCamera;
  changedAt: number;
  changed: boolean;
}

function poseDelta(a: SpatialCamera, b: SpatialCamera, sphere: boolean) {
  const x = b.target.x - a.target.x, y = b.target.y - a.target.y, z = b.target.z - a.target.z;
  const cos = Math.cos(b.yaw), sin = Math.sin(b.yaw);
  const pan = b.zoom * Math.hypot(cos * x - sin * z, Math.sin(b.pitch) * (sin * x + cos * z) - Math.cos(b.pitch) * y);
  const yaw = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
  const pitch = b.pitch - a.pitch;
  const angle = sphere ? 2 * Math.asin(Math.sqrt(Math.min(1, Math.sin(pitch / 2) ** 2 +
    Math.cos(a.pitch) * Math.cos(b.pitch) * Math.sin(yaw / 2) ** 2))) : Math.hypot(yaw, pitch);
  return { pan, angle: angle * 180 / Math.PI, scale: Math.max(b.zoom / a.zoom, a.zoom / b.zoom) };
}

export function planSpatialInformationRefresh(previous: RefreshClock | undefined, camera: SpatialCamera,
  now: number, moving: boolean, sphere: boolean, allowQuietRefresh = true): { clock: RefreshClock; refresh: boolean; checkAt?: number } {
  const refreshed = () => ({ refresh: true, clock: {
    anchor: camera, significantPose: camera, refreshedAt: now, changedAt: now, changed: false,
  } });
  if (!previous || !moving) return refreshed();
  const delta = poseDelta(previous.anchor, camera, sphere);
  const beyondThreshold = delta.pan >= 240 || delta.angle >= 20 - 1e-9 || delta.scale >= 1.25;
  const cooldownEnd = previous.refreshedAt + 200;
  if (now >= cooldownEnd && beyondThreshold) return refreshed();

  const step = poseDelta(previous.significantPose, camera, sphere);
  const significant = step.pan >= 1 || step.angle >= .25 || step.scale >= 1.003;
  const changed = delta.pan > .001 || delta.angle > .001 || delta.scale > 1.00001;
  const clock = significant || changed !== previous.changed ? { ...previous, changed, changedAt: now,
    significantPose: significant ? camera : previous.significantPose } : previous;
  if (!changed || !allowQuietRefresh) return { clock, refresh: false };
  const checkAt = Math.min(clock.changedAt + 120, beyondThreshold ? cooldownEnd : Infinity);
  return now >= checkAt ? refreshed() : { clock, refresh: false, checkAt };
}
