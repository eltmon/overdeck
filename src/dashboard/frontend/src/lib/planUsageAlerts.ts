/**
 * PAN-6057 WI-19 (D-9): near-limit Needs-you rows, derived on the client from
 * the plan-usage snapshot and usage.warn_percent — one non-blocking row per
 * active-account window at or above the threshold, until the operator
 * dismisses it or the window resets (a new reset is a new row id). The
 * dismissals live in localStorage by row id.
 *
 * Structural decision type: useDecisions imports this module, so this one
 * must not import useDecisions (lint:circular).
 */
import { useSyncExternalStore } from 'react';

export { planUsageAlertDecisions, planUsageAlertTitle, type PlanUsageAlert } from '@overdeck/contracts';

// ─── Dismissals (localStorage by row id) ───────────────────────────────────────

const DISMISSED_KEY = 'overdeck.planUsageAlerts.dismissed';
const MAX_DISMISSED = 200;
const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cached: ReadonlySet<string> = new Set();

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

export function readDismissedPlanUsageAlerts(): ReadonlySet<string> {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    try {
      const parsed = raw ? JSON.parse(raw) as unknown : [];
      cached = new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      cached = new Set();
    }
  }
  return cached;
}

export function dismissPlanUsageAlert(id: string): void {
  const next = [...readDismissedPlanUsageAlerts(), id].slice(-MAX_DISMISSED);
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
  } catch {
    cachedRaw = JSON.stringify(next);
    cached = new Set(next);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDismissedPlanUsageAlerts(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, readDismissedPlanUsageAlerts, () => cached);
}
