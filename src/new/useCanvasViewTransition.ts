import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { CanvasViewKind } from './canvasFraming';
import { createViewHandoff, type ViewFocus } from './canvasViewHandoff';

// Animate only the drawing surface. Keeping the toolbar, inspector and background
// fixed makes the change of representation legible even on very large canvases.
export function useCanvasViewTransition(
  viewport: RefObject<HTMLDivElement | null>,
  canvasId: string,
  active: CanvasViewKind,
) {
  const pending = useRef<(() => void) | null>(null);
  const destination = useRef<{ view: CanvasViewKind; duration: number }>();
  const handoff = useRef<ReturnType<typeof createViewHandoff>>();
  const [revealingPlanar, setRevealingPlanar] = useState(false);
  const interrupt = useCallback(() => {
    destination.current = undefined;
    pending.current?.();
    pending.current = null;
    handoff.current?.dispose();
    handoff.current = undefined;
    setRevealingPlanar(false);
  }, []);

  useLayoutEffect(() => {
    // The active editor and the spatial keyboard handler can consume Escape.
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) interrupt(); };
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      interrupt();
    };
  }, [canvasId, interrupt]);
  useLayoutEffect(() => {
    if (destination.current?.view !== active) return;
    const { duration } = destination.current;
    destination.current = undefined;
    const layer = viewport.current?.querySelector<SVGSVGElement | HTMLElement>('[data-granular-view], [data-canvas-world]');
    if (!layer || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { interrupt(); return; }
    handoff.current?.prepareIncoming();
    let frame: number, start: number | undefined;
    const reveal = layer.animate([{ opacity: .22 }, { opacity: 1 }], { duration, easing: 'ease-out' });
    const tick = (now: number) => {
      // Stay on the camera's wall clock. A slow render must not add a
      // second animation after the incoming camera has already settled.
      start ??= now;
      const t = Math.min(1, (now - start) / duration);
      handoff.current?.draw(true, t);
      if (t < 1) frame = requestAnimationFrame(tick);
      else interrupt();
    };
    frame = requestAnimationFrame(tick);
    pending.current = () => {
      cancelAnimationFrame(frame);
      reveal.cancel();
    };
  }, [active, viewport, interrupt]);

  const leave = useCallback((next: CanvasViewKind, neighbors: boolean, flatten?: (amount: number) => void, focus?: ViewFocus) => {
    // Both spatial views share a single neighborhood, so no reveal is needed.
    if ((neighbors && active !== '2d' && next !== '2d')
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
    const root = viewport.current;
    const layer = root?.querySelector<SVGSVGElement | HTMLElement>('[data-granular-view], [data-canvas-world]');
    if (!root || !layer) return true;
    handoff.current = focus && createViewHandoff(root, focus);

    const flattenDecks = active === 'layered' && next === '2d' && !neighbors ? flatten : undefined;
    const duration = flattenDecks ? 175 : 80;
    destination.current = { view: next, duration: flattenDecks ? 175 : 265 };
    return new Promise<boolean>(resolve => {
      const start = performance.now();
      let frame: number;
      const tick = (now: number) => {
        const t = Math.max(0, Math.min(1, (now - start) / duration));
        flattenDecks?.(t * t * (3 - 2 * t));
        handoff.current?.draw(false, t);
        layer.style.opacity = String(1 - .78 * t * t);
        if (t < 1) { frame = requestAnimationFrame(tick); return; }
        if (next === '2d') setRevealingPlanar(true);
        resolve(true);
      };
      pending.current = () => {
        cancelAnimationFrame(frame);
        layer.style.removeProperty('opacity');
        flattenDecks?.(0);
        resolve(false);
      };
      frame = requestAnimationFrame(tick);
    });
  }, [active, viewport]);

  return { leave, interrupt, revealingPlanar, requestedView: () => destination.current?.view ?? active };
}
