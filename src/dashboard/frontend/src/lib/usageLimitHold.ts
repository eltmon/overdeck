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

export { formatResetTime, heldSubjectKinds, usageLimitHoldLabel } from '@overdeck/contracts';
