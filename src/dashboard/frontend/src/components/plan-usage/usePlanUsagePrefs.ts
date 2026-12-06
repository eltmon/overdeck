/**
 * PAN-6054 (D-5): the viewer's plan-usage display prefs — unit, widget mode,
 * providers hidden from the sidebar and (PAN-6058) whether Reset now asks
 * before using a Codex reset credit — in localStorage, shared by the
 * widget, the popover and Settings → Usage. Every subscriber updates on a
 * change, also from another tab (the `storage` event).
 *
 * PAN-6055: `emptyDismissed` (the "Configure usage tracking" CTA was hidden),
 * `dismissedNotices` (one-time notices already seen) and `template` (the
 * chip text template; '' means the built-in chip).
 */
import { useSyncExternalStore } from 'react';

import type { UsageUnit } from './usageFormat';

export const PLAN_USAGE_PREFS_KEY = 'overdeck.ui.planUsage';

export interface PlanUsagePrefs {
  unit: UsageUnit;
  mode: 'compact' | 'detailed';
  hidden: string[];
  emptyDismissed: boolean;
  dismissedNotices: string[];
  template: string;
  /** Ask before using a Codex reset credit (PAN-6058); default true. */
  confirmResetCredit: boolean;
  /** PAN-6057: the limits readout beside the composer's context meter. */
  composerReadout: boolean;
}

export const DEFAULT_PLAN_USAGE_PREFS: PlanUsagePrefs = {
  unit: 'used',
  mode: 'compact',
  hidden: [],
  emptyDismissed: false,
  dismissedNotices: [],
  template: '',
  confirmResetCredit: true,
  composerReadout: true,
};

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedPrefs: PlanUsagePrefs = DEFAULT_PLAN_USAGE_PREFS;

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(PLAN_USAGE_PREFS_KEY);
  } catch {
    return null;
  }
}

function parse(raw: string | null): PlanUsagePrefs {
  if (!raw) return DEFAULT_PLAN_USAGE_PREFS;
  try {
    const value = JSON.parse(raw) as Partial<PlanUsagePrefs>;
    return {
      unit: value.unit === 'left' ? 'left' : 'used',
      mode: value.mode === 'detailed' ? 'detailed' : 'compact',
      hidden: strings(value.hidden),
      emptyDismissed: value.emptyDismissed === true,
      dismissedNotices: strings(value.dismissedNotices),
      template: typeof value.template === 'string' ? value.template : '',
      confirmResetCredit: value.confirmResetCredit !== false,
      composerReadout: value.composerReadout !== false,
    };
  } catch {
    return DEFAULT_PLAN_USAGE_PREFS;
  }
}

/** The current prefs; the same object while localStorage is unchanged. */
export function readPlanUsagePrefs(): PlanUsagePrefs {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedPrefs = parse(raw);
  }
  return cachedPrefs;
}

export function writePlanUsagePrefs(patch: Partial<PlanUsagePrefs>): void {
  const next = { ...readPlanUsagePrefs(), ...patch };
  try {
    window.localStorage.setItem(PLAN_USAGE_PREFS_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the change lives only until reload.
    cachedRaw = JSON.stringify(next);
    cachedPrefs = next;
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PLAN_USAGE_PREFS_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function usePlanUsagePrefs(): [PlanUsagePrefs, (patch: Partial<PlanUsagePrefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, readPlanUsagePrefs, () => DEFAULT_PLAN_USAGE_PREFS);
  return [prefs, writePlanUsagePrefs];
}
