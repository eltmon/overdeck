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
import { nearLimitWindows, type PlanUsageSnapshot, type PlanUsageWindow } from '@overdeck/contracts';

export interface PlanUsageAlert {
  provider: string;
  providerName: string;
  window: PlanUsageWindow;
}

export interface PlanUsageAlertDecision {
  id: string;
  source: 'agent';
  label: string;
  kinds: ReadonlyArray<string>;
  since: string;
  blocking: false;
  planUsageAlert: PlanUsageAlert;
}

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

function windowWords(window: PlanUsageWindow): string {
  return window.kind === 'scoped' || window.kind === 'pool' ? window.label : window.label.toLowerCase();
}

/** "Claude weekly at 84%". */
export function planUsageAlertTitle(alert: PlanUsageAlert): string {
  return `${alert.providerName} ${windowWords(alert.window)} at ${Math.round(alert.window.usedPercent)}%`;
}

export function planUsageAlertDecisions(
  snapshot: PlanUsageSnapshot | null,
  warnPercent: number,
  dismissed: ReadonlySet<string>,
): PlanUsageAlertDecision[] {
  return nearLimitWindows(snapshot, warnPercent)
    .filter((near) => !dismissed.has(near.id))
    .map((near) => {
      const planUsageAlert = { provider: near.provider, providerName: PROVIDER_NAMES[near.provider] ?? near.provider, window: near.window };
      return {
        id: near.id,
        source: 'agent' as const,
        label: planUsageAlertTitle(planUsageAlert),
        kinds: ['planUsageAlert'],
        since: snapshot?.generatedAt ?? '',
        blocking: false as const,
        planUsageAlert,
      };
    });
}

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
