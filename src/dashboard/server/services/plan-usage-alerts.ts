/**
 * Near-limit and exhaustion alerts from plan usage (PAN-6057 WI-18, D-9).
 *
 * Subscribes to the event store and, on every `plan_usage.changed`, checks the
 * active account of each provider (pool accounts are CLIProxy alternates and
 * would repeat one warning per login). A window at or above
 * `usage.warn_percent` gets one `warn` activity entry per reset; a used-up
 * window gets one `error` entry instead. The durable ids
 * (`plan-usage-near:<accountKey>:<windowId>:<resetBucket>` and
 * `plan-usage-out:…`) make every later snapshot of the same window a
 * duplicate, across restarts too. With `usage.notify` on, the entry also
 * raises a desktop notification and a TTS line.
 *
 * The plan-usage service has no listener API and is not edited (NFR-4), so
 * this listens to its emit-only event. Started from main.ts in the primary
 * dashboard only.
 */
import {
  isWindowExhausted,
  nearLimitWindows,
  type PlanUsageSnapshot,
  type PlanUsageWindow,
} from '@overdeck/contracts';

import { emitActivityEntryOnce, emitActivityTts } from '../../../lib/activity-logger.js';
import { readPlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { initEventStore, type StoredEvent } from '../event-store.js';
import { formatHoldClock } from './usage-limit-hold-sources.js';

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

export interface PlanUsageAlertDeps {
  readonly now: () => number;
  readonly config: () => { warnPercent: number; notify: boolean };
  readonly emitOnce: typeof emitActivityEntryOnce;
  readonly emitTts: typeof emitActivityTts;
}

const defaultDeps: PlanUsageAlertDeps = {
  now: () => Date.now(),
  config: () => readPlanUsageConfig(),
  emitOnce: emitActivityEntryOnce,
  emitTts: emitActivityTts,
};

function windowWords(window: PlanUsageWindow): string {
  return window.kind === 'scoped' || window.kind === 'pool' ? window.label : window.label.toLowerCase();
}

/** "Claude weekly limit at 84% · resets Sat 4:00 PM" or "Codex 5-hour limit reached · resets 4:00 PM". */
export function planUsageAlertMessage(provider: string, window: PlanUsageWindow, exhausted: boolean): string {
  const name = PROVIDER_NAMES[provider] ?? provider;
  const state = exhausted ? 'reached' : `at ${Math.round(window.usedPercent)}%`;
  const reset = window.resetsAt ? ` · resets ${formatHoldClock(window.resetsAt)}` : '';
  return `${name} ${windowWords(window)} limit ${state}${reset}`;
}

/** Emit the alerts one snapshot calls for; already-emitted ids come back `duplicate` and stay silent. */
export async function alertPlanUsageSnapshot(
  snapshot: PlanUsageSnapshot | null,
  deps: PlanUsageAlertDeps = defaultDeps,
): Promise<void> {
  const { warnPercent, notify } = deps.config();
  const nowMs = deps.now();
  for (const near of nearLimitWindows(snapshot, warnPercent)) {
    const exhausted = isWindowExhausted(near.window, nowMs);
    const name = PROVIDER_NAMES[near.provider] ?? near.provider;
    const outcome = await deps.emitOnce({
      id: exhausted ? `plan-usage-out:${near.key}` : near.id,
      source: 'dashboard',
      level: exhausted ? 'error' : 'warn',
      audience: 'feed',
      message: planUsageAlertMessage(near.provider, near.window, exhausted),
      desktop: notify,
    });
    if (outcome !== 'appended' || !notify) continue;
    const utterance = exhausted
      ? `${name} ${windowWords(near.window)} limit reached`
      : `${name} ${windowWords(near.window)} limit at ${Math.round(near.window.usedPercent)} percent`;
    deps.emitTts({ utterance, priority: 1, source: 'dashboard', eventType: exhausted ? 'plan-usage.out' : 'plan-usage.near' });
  }
}

let unsubscribe: (() => void) | null = null;
let running: Promise<void> = Promise.resolve();

function onEvent(event: StoredEvent): void {
  if (event.type !== 'plan_usage.changed') return;
  const snapshot = event.payload as PlanUsageSnapshot;
  // One snapshot at a time, so two quick snapshots cannot race the same id.
  running = running
    .then(() => alertPlanUsageSnapshot(snapshot))
    .catch((error: unknown) => console.warn(`[plan-usage-alerts] ${error instanceof Error ? error.message : String(error)}`));
}

/** Start listening (primary dashboard only; main.ts checks). Idempotent; a failure only warns, never stops boot. */
export async function startPlanUsageAlerts(): Promise<void> {
  if (unsubscribe) return;
  try {
    const store = await initEventStore();
    unsubscribe = store.subscribe(onEvent);
  } catch (error) {
    console.warn(`[plan-usage-alerts] not started: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function stopPlanUsageAlerts(): void {
  unsubscribe?.();
  unsubscribe = null;
}
