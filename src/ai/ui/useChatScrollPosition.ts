import { useEffect, useState, type RefObject } from 'react';

/** One reading position drives both the turn marker and the scroll controls. */
export function useChatScrollPosition(history: RefObject<HTMLDivElement>, turnKey: string) {
  const [position, setPosition] = useState({ taskId: '', atLatest: true });
  useEffect(() => {
    const element = history.current; if (!element) return;
    let frame = 0;
    const update = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const anchors = element.querySelectorAll<HTMLElement>('[data-ai-turn-anchor]');
        const atLatest = element.scrollHeight - element.scrollTop - element.clientHeight <= 8;
        let index = anchors.length - 1;
        if (!atLatest && anchors.length) {
          const top = element.getBoundingClientRect().top + 48;
          // Anchors are in vertical reading order, including inherited turns.
          let low = 0, high = anchors.length;
          while (low < high) {
            const mid = (low + high) >>> 1;
            if (anchors[mid].getBoundingClientRect().top <= top) low = mid + 1;
            else high = mid;
          }
          index = Math.max(0, low - 1);
        }
        const taskId = anchors[index]?.dataset.aiTurnAnchor ?? '';
        setPosition(previous => previous.taskId === taskId && previous.atLatest === atLatest ? previous : { taskId, atLatest });
      });
    };
    update(); element.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(update); observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); element.removeEventListener('scroll', update); };
  }, [history, turnKey]);
  return position;
}
