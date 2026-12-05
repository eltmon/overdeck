/**
 * PAN-5856: the sessions stopped at Claude Code's usage-limit menu, shown as
 * one Needs-you decision. Like fetchBackendRestartRecovery, the fetch THROWS on
 * a non-ok response or network error, so a rejected refetch leaves React
 * Query's `data` at the last successful snapshot. Does not import useDecisions
 * (lint:circular).
 */
import type { UsageLimitHoldSnapshot } from '@overdeck/contracts';
import { fetchWithTimeout } from './apiFetch';

export const USAGE_LIMIT_HOLD_QUERY_KEY = ['usage-limit-hold'] as const;

export async function fetchUsageLimitHold(signal?: AbortSignal): Promise<UsageLimitHoldSnapshot> {
  const res = await fetchWithTimeout('/api/usage-limit-hold', { signal });
  if (!res.ok) throw new Error(`GET /api/usage-limit-hold failed: ${res.status}`);
  return res.json() as Promise<UsageLimitHoldSnapshot>;
}

/** POST Resume all or Stop; resolves with the route's error text, or null on success. */
export async function postUsageLimitHold(action: 'resume-all' | 'stop'): Promise<string | null> {
  try {
    const res = await fetch(`/api/usage-limit-hold/${action}`, { method: 'POST' });
    if (res.ok) return null;
    const body = await res.json().catch(() => null) as { error?: string } | null;
    return body?.error ?? `HTTP ${res.status}`;
  } catch {
    return 'Could not reach the dashboard';
  }
}

/** PAN-6057: POST one entry's action; resolves with the route's error text, or null on success. */
export async function postUsageLimitHoldEntry(
  id: string,
  action: 'resume' | 'auto-continue',
  body?: { enabled: boolean },
): Promise<string | null> {
  try {
    const res = await fetch(`/api/usage-limit-hold/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (res.ok) return null;
    const payload = await res.json().catch(() => null) as { error?: string } | null;
    return payload?.error ?? `HTTP ${res.status}`;
  } catch {
    return 'Could not reach the dashboard';
  }
}

export function formatResetTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const MINUTE_MS = 60_000;

function windowText(snapshot: UsageLimitHoldSnapshot): string {
  const windows = new Set(snapshot.entries.map((entry) => entry.window));
  if (windows.size === 1) {
    const [window] = windows;
    if (window === 'weekly' || window === 'session') return `the ${window} usage limit`;
  }
  return 'a usage limit';
}

function resetText(snapshot: UsageLimitHoldSnapshot): string {
  const known = snapshot.entries
    .map((entry) => (entry.resetsAt ? Date.parse(entry.resetsAt) : Number.NaN))
    .filter((ms) => !Number.isNaN(ms))
    .map((ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS);
  if (known.length === 0) return 'reset time unknown';
  const earliest = new Date(Math.min(...known)).toISOString();
  const oneReset = new Set(known).size === 1 && known.length === snapshot.entries.length;
  return `${oneReset ? 'resets' : 'first resets'} ${formatResetTime(earliest)}`;
}

/** D10: "17 agents stopped on the weekly usage limit, resets Sat, Dec 6, 8:00 PM". */
export function usageLimitHoldLabel(snapshot: UsageLimitHoldSnapshot): string {
  const count = snapshot.entries.length;
  if (count === 0 && snapshot.run?.state === 'running') return 'Resuming agents after the usage limit';
  return `${count} ${count === 1 ? 'agent' : 'agents'} stopped on ${windowText(snapshot)}, ${resetText(snapshot)}`;
}

/**
 * D9: the kinds a held session keeps as its own Needs-you row. While its pane
 * shows the usage-limit menu, every pane- or runtime-derived kind (paneQuestion,
 * permissionRequest, rateLimit, agentTurnEnded, usageLimit…) describes that
 * menu, which the hold row already shows; only kinds with their own structured
 * payload stay.
 */
const HELD_SUBJECT_KINDS = new Set(['askUserQuestion', 'exitPlanMode', 'enterPlanMode', 'secretRequest', 'machineLink']);

export function heldSubjectKinds(kinds: ReadonlyArray<string>): string[] {
  return kinds.filter((kind) => HELD_SUBJECT_KINDS.has(kind));
}
