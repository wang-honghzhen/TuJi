import type { Point, Rect } from '../v3/types';
import type { CanvasViewport } from './canvasViewportStore';

export const planarCullMargin = (zoom: number) => Math.min(600, Math.round(340 / Math.max(.25, zoom)));

export function zoomPlanarAt(view: CanvasViewport, screen: Point, factor: number): CanvasViewport {
  const zoom = Math.max(.12, Math.min(3, view.zoom * factor));
  if (zoom === view.zoom) return view;
  return { zoom, x: screen.x - (screen.x - view.x) * zoom / view.zoom,
    y: screen.y - (screen.y - view.y) * zoom / view.zoom };
}

export function planarBufferStatus(mounted: Rect, margin: number, visible: Rect, zoom: number, committedZoom: number) {
  const remaining = Math.min(visible.x - mounted.x, visible.y - mounted.y,
    mounted.x + mounted.width - visible.x - visible.width,
    mounted.y + mounted.height - visible.y - visible.height) + margin;
  if (remaining <= 0) return 'outside';
  if (remaining * zoom <= Math.min(120, margin * zoom * .4) ||
    Math.max(zoom / committedZoom, committedZoom / zoom) >= 1.25) return 'near';
  return 'inside';
}
