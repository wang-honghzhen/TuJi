import { useEffect, useRef } from 'react';
import { SESSION_ICON_SIZE, SESSION_NODE_HEIGHT, SESSION_NODE_WIDTH, type PositionedSession } from './sessionGraphLayout';

export const DISMISS_DISTANCE = 120;
const DISMISS_DELAY = 100;

export interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function nearRectangle(x: number, y: number, left: number, top: number, width: number, height: number, distance = DISMISS_DISTANCE) {
  if (width <= 0 || height <= 0) return false;
  const dx = Math.max(left - x, 0, x - left - width);
  const dy = Math.max(top - y, 0, y - top - height);
  return dx * dx + dy * dy <= distance * distance;
}

export function clipRectToBounds(rect: ScreenRect, bounds: ScreenRect): ScreenRect | null {
  const left = Math.max(rect.left, bounds.left);
  const top = Math.max(rect.top, bounds.top);
  const right = Math.min(rect.left + rect.width, bounds.left + bounds.width);
  const bottom = Math.min(rect.top + rect.height, bounds.top + bounds.height);
  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function bridgeContainsPointer(x: number, y: number, trigger: ScreenRect, destination: ScreenRect, distance = DISMISS_DISTANCE) {
  const bridgeLeft = Math.min(trigger.left + trigger.width, destination.left);
  const bridgeTop = Math.min(trigger.top, destination.top);
  const bridgeRight = Math.max(trigger.left + trigger.width, destination.left + destination.width);
  const bridgeBottom = Math.max(trigger.top + trigger.height, destination.top + destination.height);
  return nearRectangle(x, y, bridgeLeft, bridgeTop, bridgeRight - bridgeLeft, bridgeBottom - bridgeTop, distance);
}

/** Pure screen-space proximity check shared by the hook and unit tests. */
export function isPointerFarFromSessionGraph({
  x, y, nodes, left, viewport, topOffset = 0, pan, trigger, activeRects = [], activeEntryRect, outside = false,
}: {
  x: number;
  y: number;
  nodes: PositionedSession[];
  left: number;
  viewport: { width: number; height: number };
  topOffset?: number;
  pan: { x: number; y: number };
  trigger?: ScreenRect | null;
  activeRects?: ScreenRect[];
  activeEntryRect?: ScreenRect | null;
  outside?: boolean;
}): boolean {
  if (outside) return true;
  const stageTop = Math.max(0, Math.min(topOffset, viewport.height));
  const stageHeight = Math.max(0, viewport.height - stageTop);
  const originX = left + 24 + pan.x;
  const originY = stageTop + stageHeight / 2 + pan.y;
  const stageBounds: ScreenRect = { left, top: stageTop, width: viewport.width, height: stageHeight };

  const nodeScreenRect = (node: PositionedSession): ScreenRect => ({
    left: originX + node.x - SESSION_NODE_WIDTH / 2,
    top: originY + node.y - SESSION_ICON_SIZE / 2,
    width: SESSION_NODE_WIDTH,
    height: SESSION_NODE_HEIGHT,
  });

  // Bridge the hovered sidebar entry to every DAG root and to the top active row's entry,
  // so diagonal movement up to the active row or over to a root never hits a dead zone.
  if (trigger) {
    const roots = nodes.filter(node => node.depth === 0);
    const destinations: ScreenRect[] = roots.length
      ? roots.map(nodeScreenRect)
      : [{ left: left + viewport.width / 2 - 180, top: stageTop + stageHeight / 2 - 24, width: 360, height: 48 }];
    if (activeEntryRect && activeEntryRect.width > 0 && activeEntryRect.height > 0) {
      destinations.push(activeEntryRect);
    }
    if (destinations.some(destination => bridgeContainsPointer(x, y, trigger, destination))) return false;
  }

  // Keep the top active-session row protected with the exact same proximity radius as DAG nodes.
  if (activeRects.some(rect => nearRectangle(x, y, rect.left, rect.top, rect.width, rect.height))) {
    return false;
  }

  if (!nodes.length) {
    // Empty canvases still allow reading the hint and opening the root-session menu.
    return !nearRectangle(x, y, left + viewport.width / 2 - 180, stageTop + stageHeight / 2 - 24, 360, 48);
  }

  // Only visible portions inside the DAG stage keep the overlay open, so clipped offscreen
  // nodes above the active strip do not create ghost hit regions.
  const nearDagNode = nodes.some(node => {
    const visible = clipRectToBounds(nodeScreenRect(node), stageBounds);
    return visible ? nearRectangle(x, y, visible.left, visible.top, visible.width, visible.height) : false;
  });
  return !nearDagNode;
}

/** Collect visible occupied screen rects inside the top active-session strip. */
export function measureActiveStripRects(strip: HTMLElement | null): { rects: ScreenRect[]; entry?: ScreenRect } {
  if (!strip) return { rects: [] };
  const rects: ScreenRect[] = [];
  const toRect = (domRect: DOMRect): ScreenRect => ({
    left: domRect.left, top: domRect.top, width: domRect.width, height: domRect.height,
  });

  const label = strip.querySelector<HTMLElement>('[data-ai-active-label]');
  const labelRect = label ? toRect(label.getBoundingClientRect()) : undefined;
  if (labelRect && labelRect.width > 0 && labelRect.height > 0) rects.push(labelRect);

  for (const control of strip.querySelectorAll<HTMLElement>('[data-ai-active-control]')) {
    const rect = toRect(control.getBoundingClientRect());
    if (rect.width > 0 && rect.height > 0) rects.push(rect);
  }

  const rail = strip.querySelector<HTMLElement>('[data-ai-active-rail]');
  let railEntry: ScreenRect | undefined;
  if (rail) {
    const railRect = toRect(rail.getBoundingClientRect());
    if (railRect.width > 0 && railRect.height > 0) {
      let occupiedLeft = Infinity;
      let occupiedRight = -Infinity;
      for (const card of rail.querySelectorAll<HTMLElement>('[data-ai-active-session], [data-ai-active-more]')) {
        const clipped = clipRectToBounds(toRect(card.getBoundingClientRect()), railRect);
        if (!clipped) continue;
        occupiedLeft = Math.min(occupiedLeft, clipped.left);
        occupiedRight = Math.max(occupiedRight, clipped.left + clipped.width);
      }
      if (occupiedRight > occupiedLeft) {
        // Cover the continuous occupied band (including narrow card gaps and the scrollbar beneath them).
        const occupiedWidth = occupiedRight - occupiedLeft;
        rects.push({
          left: occupiedLeft,
          top: railRect.top,
          width: occupiedWidth,
          height: railRect.height,
        });
        // Keep the sidebar-to-strip bridge anchored to a stable entry span even when a leading card is mostly scrolled out.
        const entryRight = Math.min(occupiedRight, occupiedLeft + Math.max(220, labelRect?.width ?? 0));
        railEntry = {
          left: occupiedLeft,
          top: labelRect ? Math.min(labelRect.top, railRect.top) : railRect.top,
          width: entryRight - occupiedLeft,
          height: railRect.top + railRect.height - (labelRect ? Math.min(labelRect.top, railRect.top) : railRect.top),
        };
      }
    }
  }

  const entry = railEntry ?? labelRect;
  return { rects, entry };
}

/** Keep a forgiving corridor between nodes and the active row; dismiss only after a sustained departure. */
export function useSessionGraphDismiss({ canvasId, nodes, left, viewport, topOffset = 0, pan, getActiveStripRects, suspended, onDismiss }: {
  canvasId: string;
  nodes: PositionedSession[];
  left: number;
  viewport: { width: number; height: number };
  topOffset?: number;
  pan: { x: number; y: number };
  getActiveStripRects?: () => { rects: ScreenRect[]; entry?: ScreenRect };
  suspended: boolean;
  onDismiss: (canvasId: null) => void;
}) {
  const latest = useRef({ nodes, left, viewport, topOffset, pan, getActiveStripRects, onDismiss });
  latest.current = { nodes, left, viewport, topOffset, pan, getActiveStripRects, onDismiss };
  const ready = !!viewport.width && !!viewport.height;
  useEffect(() => {
    if (suspended || !ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frameFallback: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined, pointer: PointerEvent | undefined, outside = false;
    const cancel = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
    const farAway = () => {
      const event = pointer; if (!event) return false;
      const { nodes, left, viewport, topOffset, pan, getActiveStripRects } = latest.current;
      const target = event.target instanceof Element ? event.target : null;
      // Hovering the trigger, menu, modal, or active-strip items directly keeps the preview open.
      if (
        event.buttons
        || document.querySelector('[aria-modal="true"]')
        || target?.closest('[data-ai-canvas-button], [data-ai-session-menu], [data-ai-active-session], [data-ai-active-control], [data-ai-active-label], [data-ai-active-more]')
      ) return false;
      const triggerDom = [...document.querySelectorAll<HTMLElement>('[data-ai-canvas-button]')]
        .find(element => element.dataset.aiCanvasButton === canvasId)?.getBoundingClientRect();
      const trigger = triggerDom ? { left: triggerDom.left, top: triggerDom.top, width: triggerDom.width, height: triggerDom.height } : null;
      const active = getActiveStripRects?.();
      return isPointerFarFromSessionGraph({
        x: event.clientX,
        y: event.clientY,
        nodes,
        left,
        viewport,
        topOffset,
        pan,
        trigger,
        activeRects: active?.rects,
        activeEntryRect: active?.entry,
        outside,
      });
    };
    const evaluate = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (frameFallback !== undefined) clearTimeout(frameFallback);
      frameFallback = undefined;
      frame = undefined;
      if (!farAway()) cancel();
      else if (timer === undefined) timer = setTimeout(() => {
        timer = undefined;
        if (farAway()) latest.current.onDismiss(null);
      }, DISMISS_DELAY);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      pointer = event; outside = false;
      if (frame === undefined) {
        frame = requestAnimationFrame(evaluate);
        // Occluded windows can defer animation frames. Bound that delay as well.
        frameFallback = setTimeout(evaluate, 32);
      }
    };
    const down = (event: PointerEvent) => { pointer = event; cancel(); };
    const leave = (event: PointerEvent) => {
      if (event.relatedTarget !== null) return;
      pointer = event; outside = true;
      if (frame === undefined) { frame = requestAnimationFrame(evaluate); frameFallback = setTimeout(evaluate, 32); }
    };
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', move, { passive: true });
    window.addEventListener('pointerdown', down, { passive: true });
    window.addEventListener('pointerout', leave, { passive: true });
    return () => {
      cancel();
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (frameFallback !== undefined) clearTimeout(frameFallback);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', move);
      window.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerout', leave);
    };
  }, [canvasId, ready, suspended]);
}
