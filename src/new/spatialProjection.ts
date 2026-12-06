import type { Point } from '../v3/types';

export interface SpatialPoint { x: number; y: number; z: number }
export interface SpatialCamera { target: SpatialPoint; yaw: number; pitch: number; zoom: number }
interface Viewport { width: number; height: number }
export interface ProjectedPoint extends Point { depth: number }

export const DEFAULT_SPATIAL_CAMERA: SpatialCamera = { target: { x: 0, y: 0, z: 0 }, yaw: -.25, pitch: .85, zoom: 1 };
export const SPHERE_PITCH_BOUNDS: [number, number] = [-Math.PI / 2 + 0.05, Math.PI / 2 - 0.05];
const LAYERED_PITCH_BOUNDS: [number, number] = [0.14, Math.PI / 2];
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** Orthographic projection of the canvas X/Z plane. Larger depth is closer to
 * the observer. At yaw zero and pitch π/2 the mapping agrees with the 2D view. */
function projectPoint(p: SpatialPoint, camera: SpatialCamera, viewport: Viewport): ProjectedPoint {
  const x = p.x - camera.target.x, y = p.y - camera.target.y, z = p.z - camera.target.z;
  const cos = Math.cos(camera.yaw), sin = Math.sin(camera.yaw), along = sin * x + cos * z;
  const incline = Math.sin(camera.pitch), rise = Math.cos(camera.pitch);
  return { x: viewport.width / 2 + camera.zoom * (cos * x - sin * z),
    y: viewport.height / 2 + camera.zoom * (incline * along - rise * y), depth: rise * along + incline * y };
}

/** Reuse the camera basis for every object drawn in this frame. */
export function createSpatialProjection(camera: SpatialCamera, viewport: Viewport) {
  const cos = Math.cos(camera.yaw), sin = Math.sin(camera.yaw);
  const incline = Math.sin(camera.pitch), rise = Math.cos(camera.pitch), zoom = camera.zoom;
  const cx = viewport.width / 2, cy = viewport.height / 2;
  const target = camera.target;
  function point(p: SpatialPoint): ProjectedPoint {
    const x = p.x - target.x, y = p.y - target.y, z = p.z - target.z;
    const along = sin * x + cos * z;
    return { x: cx + zoom * (cos * x - sin * z), y: cy + zoom * (incline * along - rise * y),
      depth: rise * along + incline * y };
  }
  /** Intersect a screen position with the horizontal plane that owns the object. */
  function onPlane(screen: Point, height: number): Point {
    const across = (screen.x - cx) / zoom;
    const along = ((screen.y - cy) / zoom + rise * (height - target.y)) /
      (Math.abs(incline) > 1e-7 ? incline : 1e-7);
    return { x: target.x + cos * across + sin * along, y: target.z - sin * across + cos * along };
  }
  const direction = { x: rise * sin, y: incline, z: rise * cos };
  function onSphere(screen: Point, radius: number): SpatialPoint | undefined {
    const center = point({ x: 0, y: 0, z: 0 });
    const across = (screen.x - center.x) / (zoom * radius);
    const down = (screen.y - center.y) / (zoom * radius);
    const chord = 1 - across * across - down * down;
    if (chord < 0.007) return;
    const toward = Math.sqrt(chord);
    const along = down * incline + toward * rise;
    return { x: cos * across + sin * along, y: toward * incline - down * rise, z: -sin * across + cos * along };
  }
  return { point, onPlane, onSphere, direction };
}

/** Shift camera target in the orthographic screen plane so projected points move by (dx, dy)
 *  pixels identically at every pitch (including low horizon pitch < asin(0.32)), with zero drift. */
export function shiftSpatialCameraScreen(camera: SpatialCamera, dx: number, dy: number): SpatialCamera {
  const cos = Math.cos(camera.yaw), sin = Math.sin(camera.yaw);
  const incline = Math.sin(camera.pitch), rise = Math.cos(camera.pitch);
  const sx = -dx / camera.zoom, sy = -dy / camera.zoom;
  return {
    ...camera,
    target: {
      x: camera.target.x + sx * cos + sy * incline * sin,
      y: camera.target.y - sy * rise,
      z: camera.target.z - sx * sin + sy * incline * cos,
    },
  };
}

export function orbitSpatialCamera(camera: SpatialCamera, dx: number, dy: number, pivot?: SpatialPoint,
  pitchBounds: [number, number] = LAYERED_PITCH_BOUNDS): SpatialCamera {
  const next = { ...camera, yaw: (camera.yaw - dx * .007) % (2 * Math.PI),
    pitch: clamp(camera.pitch + dy * .007, ...pitchBounds) };
  if (!pivot) return next;
  // Orbit around the picked point without snapping it to the middle of the screen
  // and without low-pitch drift or horizontal target runaway.
  const offset = projectPoint(pivot, camera, { width: 0, height: 0 });
  return shiftSpatialCameraScreen({ ...next, target: pivot }, offset.x, offset.y);
}

/**
 * Roll the giant hollow globe while keeping its center strictly locked at the viewport center.
 * Angular speed scales inversely with the globe's current screen radius so dragging feels 1:1
 * against the curved surface at every zoom level (broad turns at overview, silky map-like pan up close)
 * while keeping upright north-up orientation so 2D layouts and text never flip upside down.
 */
export function rollGlobeCamera(camera: SpatialCamera, dx: number, dy: number, screenRadius: number): SpatialCamera {
  const effRadius = Math.max(110, screenRadius);
  // Exact 1:1 equatorial skin-drag speed while preserving north-up upright orientation near the poles (P2-3).
  const radPerPx = 1.0 / effRadius;
  const latFactor = Math.max(0.25, Math.cos(camera.pitch));
  return {
    target: { x: 0, y: 0, z: 0 },
    yaw: (camera.yaw - (dx * radPerPx) / latFactor) % (2 * Math.PI),
    pitch: clamp(camera.pitch + dy * radPerPx, ...SPHERE_PITCH_BOUNDS),
    zoom: camera.zoom,
  };
}

/** Translate along the target's horizontal plane to move the world by dx/dy screen pixels. */
export function panSpatialCamera(camera: SpatialCamera, dx: number, dy: number): SpatialCamera {
  const pitchFactor = Math.max(0.32, Math.sin(camera.pitch));
  const across = -dx / camera.zoom, along = -dy / (camera.zoom * pitchFactor);
  const cos = Math.cos(camera.yaw), sin = Math.sin(camera.yaw);
  return { ...camera, target: { x: camera.target.x + across * cos + along * sin, y: camera.target.y,
    z: camera.target.z - across * sin + along * cos } };
}

export function zoomSpatialCamera(camera: SpatialCamera, factor: number, anchor?: Point, viewport?: Viewport): SpatialCamera {
  if (!Number.isFinite(factor) || factor <= 0) return camera;
  const zoom = clamp(camera.zoom * factor, Math.min(camera.zoom, .003), 8);
  const next = { ...camera, zoom };
  const offset = 1 - zoom / camera.zoom;
  return anchor && viewport ? shiftSpatialCameraScreen(next, offset * (anchor.x - viewport.width / 2), offset * (anchor.y - viewport.height / 2)) : next;
}
