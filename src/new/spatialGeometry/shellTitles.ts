import type { Point, Rect } from '../../v3/types';

// Offsets from the alphabetic baseline at text-anchor="start". The advance
// shifts that baseline for text-anchor="end", even for overhanging glyphs.
export interface CaptionMetrics {
  advance: number; left: number; right: number; top: number; bottom: number;
}

export function createCaptionMeasurer(font: string) {
  const cache = new Map<string, CaptionMetrics>();
  const ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  if (ctx) {
    ctx.font = font;
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
  }
  return (caption: string) => {
    const cached = cache.get(caption);
    if (cached) return cached;
    const m = ctx?.measureText(caption);
    const advance = m?.width ?? caption.length * 13;
    // Two pixels cover the SVG's 3 px outline; reserve the larger of
    // the font box and actual ink (including fallback fonts and marks).
    const result = { advance,
      left: Math.floor(Math.min(0, -(m?.actualBoundingBoxLeft ?? 0))) - 2,
      right: Math.ceil(Math.max(advance, m?.actualBoundingBoxRight ?? advance)) + 2,
      top: -Math.ceil(Math.max(m?.actualBoundingBoxAscent ?? 12, m?.fontBoundingBoxAscent ?? 12)) - 2,
      bottom: Math.ceil(Math.max(m?.actualBoundingBoxDescent ?? 4, m?.fontBoundingBoxDescent ?? 4)) + 2 };
    cache.set(caption, result);
    return result;
  };
}

export interface PlatformTitlePlacement {
  x: number;
  y: number;
  cornerIdx: number;
  align: 'start' | 'end';
  dy: number;
}

/** Place a layered deck caption cleanly beside one of its projected polygon corners
 *  without overlapping reserved nodes, focal labels, or higher-priority titles. */
export function placePlatformTitle(
  corners: readonly Point[],
  ink: CaptionMetrics,
  viewport: Rect,
  reserve: (bounds: Rect) => boolean,
): PlatformTitlePlacement | undefined {
  if (corners.length < 4) return;
  const paddedAdvance = Math.ceil(ink.advance * 1.06) + 6;
  const leftOff = Math.min(-4, ink.left - 1), topOff = Math.min(-15, ink.top - 1);
  const width = Math.max(paddedAdvance + 4, ink.right + 4) - leftOff;
  const height = Math.max(10, ink.bottom + 2) - topOff;
  if (width > viewport.width || height > viewport.height) return;
  const right = viewport.x + viewport.width, bottom = viewport.y + viewport.height;

  // Prefer topmost corner first, then upper-left / upper-right, finally bottommost.
  const order = [0, 1, 2, 3].sort((a, b) => corners[a].y - corners[b].y || corners[a].x - corners[b].x);
  const pad = 3;
  for (let rank = 0; rank < order.length; rank++) {
    const idx = order[rank];
    const c = corners[idx];
    if (c.x < viewport.x - 24 || c.x > right + 24 || c.y < viewport.y - 18 || c.y > bottom + 18) continue;
    const isBottom = rank === order.length - 1;
    const dyChoices = isBottom ? [14, -5] : [-5, 13];
    for (const dy of dyChoices) {
      const baseline = c.y + dy;
      const boxY = baseline + topOff;
      if (boxY < viewport.y + pad || boxY + height > bottom - pad) continue;
      const horiz: Array<{ align: 'start' | 'end'; anchorX: number; startX: number }> = [
        { align: 'start', anchorX: c.x + 5, startX: c.x + 5 },
        { align: 'end', anchorX: c.x - 5, startX: c.x - 5 - paddedAdvance },
      ];
      for (const h of horiz) {
        const boxX = h.startX + leftOff;
        if (boxX < viewport.x + pad || boxX + width > right - pad) continue;
        if (reserve({ x: boxX, y: boxY, width, height })) {
          return { x: h.anchorX, y: baseline, cornerIdx: idx, align: h.align, dy };
        }
      }
    }
  }
}
