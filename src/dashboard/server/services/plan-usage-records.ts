/**
 * PAN-6058: the plan-usage service's per-account records, moved out of
 * plan-usage-service.ts (file-size ceiling): the record shape, its contract
 * mapping and the functions that update one record from a reading or a
 * failure. Pure: no module state, no I/O.
 */
import type {
  PlanUsageAccount,
  PlanUsageAccountStatus,
  PlanUsageBreakdownRow,
  PlanUsageCredits,
  PlanUsageResetCredits,
  PlanUsageSource,
  PlanUsageWindow,
} from '@overdeck/contracts';

import { windowsChanged } from './plan-usage-files.js';
import { current, httpError, iso } from './plan-usage-helpers.js';
import { getCodexResetCreditsOverlay } from './plan-usage-reset-credits-state.js';

export const PLAN_USAGE_KEEP_GOOD_MS = 30 * 60_000;
export const PLAN_USAGE_KEEP_GOOD_AFTER_429_MS = 24 * 60 * 60_000;

export type UsageResponse = { status: number; retryAfterSec: number | null; body: unknown };

export type UnitOutcome = { ok: true } | { ok: false; retryAfterSec: number | null };

export interface GoodReading {
  windows: readonly PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  breakdown: readonly PlanUsageBreakdownRow[];
  resetCredits: PlanUsageResetCredits | null;
  /** When this reading was taken (ms). */
  at: number;
}

/** One account's server-side record; `toAccount` turns it into the contract shape. */
export interface AccountRecord {
  key: string;
  provider: 'claude' | 'codex';
  label: string;
  email: string | null;
  isNative: boolean;
  plan: string | null;
  routingRank: number | null;
  status: PlanUsageAccountStatus;
  error: string | null;
  source: PlanUsageSource | null;
  checkedAt: number | null;
  good: GoodReading | null;
  keepGoodMs: number;
  fetching: boolean;
  /** The login this reading belongs to (Codex account id or email, Claude email); null when unknown. */
  identity: string | null;
  /** PAN-6058: the last read failed with 401/403, or the native login is missing. */
  needsSignIn: boolean;
}

export function nativeRecord(provider: 'claude' | 'codex'): AccountRecord {
  return {
    key: `${provider}:native`,
    provider,
    label: provider === 'claude' ? 'Claude Code sign-in' : 'Codex sign-in',
    email: null,
    isNative: true,
    plan: null,
    routingRank: null,
    status: 'fetching',
    error: null,
    source: null,
    checkedAt: null,
    good: null,
    keepGoodMs: PLAN_USAGE_KEEP_GOOD_MS,
    fetching: false,
    identity: null,
    needsSignIn: false,
  };
}

export function toAccount(record: AccountRecord, nowMs: number): PlanUsageAccount {
  const kept = record.good !== null && (record.status !== 'error' || nowMs - record.good.at <= record.keepGoodMs)
    ? record.good
    : null;
  return {
    key: record.key,
    provider: record.provider,
    label: record.label,
    email: record.email,
    isNative: record.isNative,
    plan: record.plan,
    status: record.fetching ? 'fetching' : record.status,
    error: record.error,
    stale: kept !== null && record.status === 'error',
    source: record.source,
    checkedAt: iso(record.checkedAt),
    lastGoodAt: iso(record.good?.at ?? null),
    windows: kept ? current(kept.windows, nowMs) : [],
    credits: kept ? kept.credits : null,
    breakdown: kept ? [...kept.breakdown] : [],
    routingRank: record.routingRank,
    resetCredits: record.key === 'codex:native' ? getCodexResetCreditsOverlay() ?? (kept ? kept.resetCredits : null) : (kept ? kept.resetCredits : null),
    needsSignIn: record.needsSignIn,
  };
}

/** A login that is gone or cannot report usage: forget its reading so nothing old is served. */
export function setNoUsage(record: AccountRecord, status: 'not_configured' | 'unavailable', error: string | null): void {
  record.status = status;
  record.error = error;
  record.needsSignIn = status === 'not_configured';
  record.good = null;
  record.checkedAt = null;
  record.source = null;
  if (status === 'not_configured') {
    record.email = null;
    record.plan = null;
    record.identity = null;
  }
}

/**
 * A native login that switched to another account must not keep showing the
 * old account's reading (retained for up to 24 h after a failure): forget it.
 */
export function noteIdentity(record: AccountRecord, identity: string | null): void {
  if (identity !== null && record.identity !== null && identity !== record.identity) {
    record.good = null;
    record.checkedAt = null;
    record.source = null;
    record.status = 'fetching';
    record.error = null;
  }
  if (identity !== null) record.identity = identity;
}

/** Mark a native account failed with a fixed message; 429 keeps the last good reading for 24 h. */
export function failAccount(record: AccountRecord, error: string, status = 0): void {
  record.status = 'error';
  record.error = error;
  record.needsSignIn = status === 401 || status === 403;
  record.keepGoodMs = status === 429 ? PLAN_USAGE_KEEP_GOOD_AFTER_429_MS : PLAN_USAGE_KEEP_GOOD_MS;
}

/** Turn an upstream response into an outcome, updating `record` (read is the provider's parsed reading). */
export function applyResponse(
  record: AccountRecord,
  response: UsageResponse,
  parse: (body: unknown) => {
    windows: PlanUsageWindow[]; credits: PlanUsageCredits | null; breakdown?: PlanUsageBreakdownRow[]; resetCredits?: PlanUsageResetCredits | null;
  } | null,
  nowMs: number,
): UnitOutcome {
  if (response.status < 200 || response.status > 299) {
    failAccount(record, httpError(record.provider, response.status), response.status);
    return { ok: false, retryAfterSec: response.retryAfterSec };
  }
  const reading = parse(response.body);
  if (!reading) {
    failAccount(record, 'unreadable usage response');
    return { ok: false, retryAfterSec: null };
  }
  record.status = 'ok';
  record.error = null;
  record.needsSignIn = false;
  record.source = 'oauth';
  record.checkedAt = nowMs;
  record.good = {
    windows: reading.windows, credits: reading.credits, breakdown: reading.breakdown ?? [], resetCredits: reading.resetCredits ?? null, at: nowMs,
  };
  return { ok: true };
}

/**
 * Merge a live reading into a native account. Windows in `windows` replace
 * the same ids and every other window is kept. `checkedAt` advances (so the
 * snapshot changes) only when a window changed (D-19).
 */
export function mergeLive(
  record: AccountRecord,
  windows: readonly PlanUsageWindow[],
  credits: PlanUsageCredits | null,
  source: PlanUsageSource,
  observedAt: number,
): void {
  const prev = record.good?.windows ?? [];
  if (record.good !== null && !windowsChanged(prev, windows)) return;
  const byId = new Map(prev.map((window) => [window.id, window] as const));
  for (const window of windows) byId.set(window.id, window);
  record.good = {
    windows: [...byId.values()],
    credits: credits ?? record.good?.credits ?? null,
    breakdown: record.good?.breakdown ?? [],
    resetCredits: record.good?.resetCredits ?? null,
    at: observedAt,
  };
  record.status = 'ok';
  record.error = null;
  record.needsSignIn = false;
  record.source = source;
  record.checkedAt = observedAt;
}
