/**
 * Usage-limit hold state that outlives the in-memory hold set (PAN-6057 WI-11).
 *
 * - Cancelled auto-continues: the operator's "Cancel" on one held session's
 *   auto-continue, kept in `~/.overdeck/state/usage-limit-hold-cancelled.json`
 *   keyed `<session>:<limitKey>`, so a dashboard restart (which rebuilds the
 *   hold set from the sessions) does not turn it back on. Written by
 *   temp-file rename; entries older than 7 days are dropped on write.
 * - `snoozeIfLimited`: `usage.snooze_limited` snoozes a held conversation until its reset.
 * - The UAT fixture: when `OVERDECK_USAGE_LIMIT_HOLD_FIXTURE` names a JSON
 *   file of `UsageLimitHoldEntry[]`, the snapshot lists those entries (peer
 *   dashboards included). It is read once, asynchronously; the snapshot shows
 *   no entries until the read finishes.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { UsageLimitHoldEntry } from '@overdeck/contracts';

import { writeFileAtomic } from '../../../lib/model-presets/state.js';
import { getOverdeckHome } from '../../../lib/paths.js';

export const USAGE_LIMIT_HOLD_FIXTURE_ENV = 'OVERDECK_USAGE_LIMIT_HOLD_FIXTURE';
const CANCEL_TTL_MS = 7 * 24 * 60 * 60_000;

export function cancelledStorePath(): string {
  return join(getOverdeckHome(), 'state', 'usage-limit-hold-cancelled.json');
}

/** `<session>:<limitKey>` → when it was cancelled (ms). Missing or unreadable file: none. */
export async function loadCancelledAutoContinues(): Promise<Map<string, number>> {
  try {
    const parsed = JSON.parse(await readFile(cancelledStorePath(), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed as Record<string, unknown>).filter((pair): pair is [string, number] => typeof pair[1] === 'number'),
    );
  } catch {
    return new Map();
  }
}

export async function saveCancelledAutoContinues(cancelled: ReadonlyMap<string, number>, nowMs: number): Promise<void> {
  const kept = Object.fromEntries([...cancelled].filter(([, at]) => nowMs - at <= CANCEL_TTL_MS));
  await writeFileAtomic(cancelledStorePath(), `${JSON.stringify(kept, null, 2)}\n`, 0o600);
}

/** WI-11: once per new conversation entry with a known reset, when `usage.snooze_limited` is on. */
export function snoozeIfLimited(
  entry: UsageLimitHoldEntry,
  deps: { snoozeLimited: () => boolean; snoozeConversation: (name: string, untilIso: string) => void },
): void {
  if (entry.kind !== 'conversation' || entry.resetsAt === null || !deps.snoozeLimited()) return;
  try {
    deps.snoozeConversation(entry.id, entry.resetsAt);
  } catch (error) {
    console.warn(`[usage-limit-hold] snooze of ${entry.id} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let fixture: { path: string; entries: UsageLimitHoldEntry[] } | null = null;
let fixtureLoading: string | null = null;

/** The fixture's entries when the env names one; null when fixture mode is off. */
export function usageLimitHoldFixtureEntries(): UsageLimitHoldEntry[] | null {
  const path = process.env[USAGE_LIMIT_HOLD_FIXTURE_ENV];
  if (!path) return null;
  if (fixture?.path === path) return fixture.entries;
  if (fixtureLoading !== path) {
    fixtureLoading = path;
    void readFile(path, 'utf8')
      .then((text) => {
        const parsed = JSON.parse(text) as unknown;
        fixture = { path, entries: Array.isArray(parsed) ? (parsed as UsageLimitHoldEntry[]) : [] };
      })
      .catch((error: unknown) => {
        console.warn(`[usage-limit-hold] fixture ${path} unreadable: ${error instanceof Error ? error.message : String(error)}`);
        fixture = { path, entries: [] };
      });
  }
  return [];
}

/** Test seam. */
export function _resetUsageLimitHoldFixtureForTests(): void {
  fixture = null;
  fixtureLoading = null;
}
