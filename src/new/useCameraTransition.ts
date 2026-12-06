import { useCallback, useEffect, useRef, useState } from 'react';

/** Keep the camera interruptible while following a new neighborhood focus. */
export function useCameraTransition() {
  const frame = useRef<number>();
  const transitionToken = useRef(0);
  const [animating, setAnimating] = useState(false);
  const invalidate = useCallback(() => {
    transitionToken.current++;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }, []);
  const cancel = useCallback(() => {
    const wasAnimating = frame.current !== undefined;
    invalidate();
    if (wasAnimating) setAnimating(false);
  }, [invalidate]);
  useEffect(() => invalidate, [invalidate]);
  const animate = useCallback((paint: (progress: number) => void, duration = 300, easing: 'smoothstep' | 'easeOut' = 'smoothstep') => {
    invalidate();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAnimating(false);
      paint(1);
      return;
    }
    const token = transitionToken.current;
    setAnimating(true);
    let start: number | undefined;
    function step(now: number) {
      if (token !== transitionToken.current) return;
      start ??= now;
      const t = Math.min(1, (now - start) / Math.max(1, duration));
      const eased = easing === 'easeOut' ? 1 - Math.pow(1 - t, 3) : t * t * (3 - 2 * t);
      if (t >= 1) {
        frame.current = undefined;
        setAnimating(false);
      }
      paint(eased);
      if (t < 1 && token === transitionToken.current) frame.current = requestAnimationFrame(step);
    }
    frame.current = requestAnimationFrame(step);
  }, [invalidate]);
  return { animate, cancel, animating };
}
