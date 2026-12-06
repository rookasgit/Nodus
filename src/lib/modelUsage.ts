// Records which model actually answered each AI call, so the UI can show it.
// In the Claude artifact build the requested model can be swapped for its tier
// when the viewer's plan cannot use it; this makes that visible.

import { useSyncExternalStore } from 'react';

export interface ServedModelEntry {
  requested: string; // display name asked for
  served: string; // display name that answered
  calls: number;
}

let entries: ServedModelEntry[] = [];
const listeners = new Set<() => void>();

export function recordServedModel(requested: string, served: string) {
  const existing = entries.find((e) => e.requested === requested && e.served === served);
  entries = existing
    ? entries.map((e) => (e === existing ? { ...e, calls: e.calls + 1 } : e))
    : [...entries, { requested, served, calls: 1 }];
  if (requested !== served) {
    console.info(`[Nodus] ${requested} was not available; answered by ${served}.`);
  }
  listeners.forEach((l) => l());
}

/** The current list (tests and non-React callers). */
export function getServedModels(): ServedModelEntry[] {
  return entries;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useServedModels(): ServedModelEntry[] {
  return useSyncExternalStore(subscribe, () => entries, () => entries);
}
