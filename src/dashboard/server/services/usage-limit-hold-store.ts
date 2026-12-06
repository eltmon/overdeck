/**
 * Usage-limit hold state that outlives the in-memory hold set (PAN-6057 WI-11).
 *
 * - The hold memory, kept in `~/.overdeck/state/usage-limit-hold-state.json`
 *   (mode 0600, written by temp-file rename) so a dashboard restart or
 *   `pan reload`, which rebuilds the hold set from the sessions, neither turns
 *   a cancelled auto-continue back on nor resets the automatic-resume rails:
 *   the operator's cancels (`<session>:<limitKey>`, dropped after 7 days), the
 *   reset each session was last tried for automatically (one attempt per reset,
 *   dropped 7 days after that reset), the limit key each session was last
 *   resumed from (D-6), and its automatic resume times (the 3-in-24-h cap).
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
const KEEP_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** The hold's memory across dashboard restarts; every map is keyed by session except `cancelled`. */
export interface HoldMemory {
  /** `<session>:<limitKey>` → when the operator cancelled that entry's auto-continue (ms). */
  readonly cancelled: Map<string, number>;
  /** The reset instant of each session's last automatic attempt (D4: one per reset). */
  readonly lastAutoAttempt: Map<string, string>;
  /** D-6: the limit key each session was last resumed from; the same failed turn is not held again. */
  readonly resumedKeys: Map<string, string>;
  /** Each session's automatic resume times (ms), for the 3-in-24-h cap. */
  readonly autoResumeTimes: Map<string, number[]>;
}

export function emptyHoldMemory(): HoldMemory {
  return { cancelled: new Map(), lastAutoAttempt: new Map(), resumedKeys: new Map(), autoResumeTimes: new Map() };
}

export function holdStatePath(): string {
  return join(getOverdeckHome(), 'state', 'usage-limit-hold-state.json');
}

/** The session's automatic resumes within the last 24 h. */
export function recentAutoResumes(memory: HoldMemory | null, session: string, nowMs: number): number[] {
  return (memory?.autoResumeTimes.get(session) ?? []).filter((at) => nowMs - at < DAY_MS);
}

function entriesOf<T>(value: unknown, keep: (v: unknown) => v is T): Array<[string, T]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).filter((pair): pair is [string, T] => keep(pair[1]));
}

const isNumber = (v: unknown): v is number => typeof v === 'number';
const isString = (v: unknown): v is string => typeof v === 'string';
const isNumbers = (v: unknown): v is number[] => Array.isArray(v) && v.every(isNumber);

/** The saved memory; a missing or unreadable file is an empty memory. */
export async function loadHoldMemory(): Promise<HoldMemory> {
  try {
    const parsed = JSON.parse(await readFile(holdStatePath(), 'utf8')) as Record<string, unknown> | null;
    return {
      cancelled: new Map(entriesOf(parsed?.['cancelled'], isNumber)),
      lastAutoAttempt: new Map(entriesOf(parsed?.['lastAutoAttempt'], isString)),
      resumedKeys: new Map(entriesOf(parsed?.['resumedKeys'], isString)),
      autoResumeTimes: new Map(entriesOf(parsed?.['autoResumeTimes'], isNumbers)),
    };
  } catch {
    return emptyHoldMemory();
  }
}

/** Write the memory, without what no rule reads any more. */
export async function saveHoldMemory(memory: HoldMemory, nowMs: number): Promise<void> {
  const state = {
    cancelled: Object.fromEntries([...memory.cancelled].filter(([, at]) => nowMs - at <= KEEP_MS)),
    lastAutoAttempt: Object.fromEntries([...memory.lastAutoAttempt].filter(([, reset]) => nowMs - Date.parse(reset) <= KEEP_MS)),
    resumedKeys: Object.fromEntries(memory.resumedKeys),
    autoResumeTimes: Object.fromEntries(
      [...memory.autoResumeTimes.keys()]
        .map((session) => [session, recentAutoResumes(memory, session, nowMs)] as const)
        .filter(([, times]) => times.length > 0),
    ),
  };
  await writeFileAtomic(holdStatePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

/** WI-11: once per new conversation entry with a known reset, when `usage.snooze_limited` is on. */
export function snoozeIfLimited(
  entry: UsageLimitHoldEntry,
  deps: { snoozeLimited: () => boolean; snoozeConversation: (name: string, untilIso: string) => void },
): void {
  // A reset already past (the entry re-created when an earlier snooze ended) needs no snooze.
  if (entry.kind !== 'conversation' || entry.resetsAt === null || Date.parse(entry.resetsAt) <= Date.now() || !deps.snoozeLimited()) return;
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
