import { useMemo, useState } from 'react';

const EMPTY_REFS: readonly string[] = [];

interface Visit {
  key: string;
  /** Whether the AI reference slot is currently active (lit) for this segment. */
  active: boolean;
  /** Optional explicit subset triggered by clicking an inline AI reference link. */
  located?: readonly string[];
}

/**
 * AI references live in their own independent slot, separate from the user's
 * manual selection. New AI segments replace only the AI slot and never alter
 * user-selected objects; users cannot dismiss individual AI refs via Ctrl+click,
 * and instead toggle the whole AI slot via the reply panel display button.
 */
export function useAiCanvasSelection(key: string, previouslyLocated: boolean, partRefs: readonly string[]) {
  const initialVisit = (): Visit => ({
    key,
    active: partRefs.length > 0 && !previouslyLocated,
  });
  const [visit, setVisit] = useState<Visit>(initialVisit);
  // Capture first-visit eligibility at entry. An acknowledgement arriving halfway
  // through the current part must not turn off references already active on canvas.
  const current = visit.key === key ? visit : initialVisit();
  if (visit.key !== key) setVisit(current);

  const refs = current.active ? (current.located ?? partRefs) : EMPTY_REFS;
  const targets = useMemo(() => new Set(refs), [refs]);
  const active = current.active && targets.size > 0;

  return {
    targets,
    active,
    hasCandidates: (current.located ?? partRefs).length > 0,
    activate: (located?: readonly string[], visitKey = key) =>
      setVisit({ key: visitKey, active: true, located }),
    deactivate: () =>
      setVisit(prev => ({ key: prev.key === key ? prev.key : key, active: false })),
    toggle: () =>
      setVisit(prev => {
        const base = prev.key === key ? prev : initialVisit();
        return base.active
          ? { key, active: false }
          : { key, active: true };
      }),
  };
}
