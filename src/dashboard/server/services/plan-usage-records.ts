/**
 * PAN-6055: the plan-usage service's per-account records and the pure rules
 * that act on them, extracted from `plan-usage-service.ts` so the service has
 * room for the S2 providers.
 *
 * An `AccountRecord` is one account's server-side state; `toAccount` turns it
 * into the contract shape, keeping the last good reading 30 min after a failed
 * read (24 h after a 429) with `stale: true` and dropping windows whose reset
 * has passed (NFR-3). `nextAttempt` is the backoff arithmetic: 30 s × 2ⁿ⁻¹
 * capped at 15 min, never shorter than `Retry-After`. Errors are fixed short
 * strings (NFR-4), never upstream body text.
 */

import type {
  PlanUsageAccount,
  PlanUsageAccountStatus,
  PlanUsageBalance,
  PlanUsageBreakdownRow,
  PlanUsageCredits,
  PlanUsageResetCredits,
  PlanUsageSource,
  PlanUsageWindow,
} from '@overdeck/contracts';
import { isOlderWindow, windowsChanged } from './plan-usage-files.js';
import { getCodexResetCreditsOverlay } from './plan-usage-reset-credits-state.js';
import { RequestTimeLimitError } from '../../../lib/time-limit.js';

export const PLAN_USAGE_REQUEST_TIMEOUT_MS = 10_000;
export const PLAN_USAGE_BACKOFF_BASE_MS = 30_000;
export const PLAN_USAGE_BACKOFF_MAX_MS = 15 * 60_000;
export const PLAN_USAGE_KEEP_GOOD_MS = 30 * 60_000;
export const PLAN_USAGE_KEEP_GOOD_AFTER_429_MS = 24 * 60 * 60_000;

export interface GoodReading {
  windows: readonly PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  breakdown: readonly PlanUsageBreakdownRow[];
  /** Prepaid balances (PAN-6055), when the provider reports them. */
  balances?: readonly PlanUsageBalance[];
  /** Banked reset credits (PAN-6058), when the provider reports them. */
  resetCredits?: PlanUsageResetCredits | null;
  /** When this reading was taken (ms). */
  at: number;
}

/** One account's server-side record; `toAccount` turns it into the contract shape. */
export interface AccountRecord {
  key: string;
  provider: string;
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

export function nativeRecord(provider: string, label: string): AccountRecord {
  return {
    key: `${provider}:native`,
    provider,
    label,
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

export function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** Drop windows whose reset has passed (NFR-3). An unparseable reset is kept. */
export function current(windows: readonly PlanUsageWindow[], nowMs: number): PlanUsageWindow[] {
  return windows.filter((window) => {
    if (window.resetsAt === null) return true;
    const at = Date.parse(window.resetsAt);
    return Number.isNaN(at) || at > nowMs;
  });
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
    ...(kept?.balances ? { balances: [...kept.balances] } : {}),
    // PAN-6058: codex:native's credits come from the app-server overlay when one was read.
    resetCredits: (record.key === 'codex:native' ? getCodexResetCreditsOverlay() : null) ?? kept?.resetCredits ?? null,
    needsSignIn: record.needsSignIn,
  };
}

// ─── Scheduling ──────────────────────────────────────────────────────────────

export interface UnitState {
  failures: number;
  nextDueAt: number;
  lastAttemptAt: number | null;
  /** The provider's Retry-After deadline (ms), or after a 429 the full backoff; nothing polls before it. */
  retryNotBefore: number;
  /** Consecutive reads the provider refused (401/403). */
  authRejections: number;
}

/** `authRejected`: the provider refused the credential (401/403). `throttled`: the provider answered HTTP 429. */
export type UnitOutcome = { ok: true } | { ok: false; retryAfterSec: number | null; authRejected?: boolean; throttled?: boolean };

/** After this many consecutive 401/403 answers a unit is parked (PAN-6055 security review). */
export const PLAN_USAGE_AUTH_PARK_AFTER = 3;
/**
 * How long a parked unit waits. A credential, access or source change
 * (`markPlanUsageDue`) reads it at once; a sign-in file another tool owns can
 * change without Overdeck knowing, so parking is long but not forever.
 */
export const PLAN_USAGE_AUTH_PARK_MS = 6 * 60 * 60_000;

/**
 * The schedule after one attempt: on success the next read is one refresh
 * interval away; on failure it backs off 30 s × 2ⁿ⁻¹ capped at 15 min, and
 * never sooner than the provider's `Retry-After`. After
 * PLAN_USAGE_AUTH_PARK_AFTER consecutive 401/403 answers the unit is parked
 * for PLAN_USAGE_AUTH_PARK_MS, so a dead credential is not retried every
 * 15 min.
 */
export function nextAttempt(
  state: Pick<UnitState, 'failures' | 'retryNotBefore'> & Partial<Pick<UnitState, 'authRejections'>>,
  outcome: UnitOutcome,
  nowMs: number,
  refreshMinutes: number,
): Pick<UnitState, 'failures' | 'nextDueAt' | 'retryNotBefore' | 'authRejections'> {
  if (outcome.ok) {
    return { failures: 0, nextDueAt: nowMs + refreshMinutes * 60_000, retryNotBefore: state.retryNotBefore, authRejections: 0 };
  }
  const failures = state.failures + 1;
  const authRejections = outcome.authRejected ? (state.authRejections ?? 0) + 1 : 0;
  const backoff = Math.min(PLAN_USAGE_BACKOFF_BASE_MS * 2 ** (failures - 1), PLAN_USAGE_BACKOFF_MAX_MS);
  const retryAfterMs = (outcome.retryAfterSec ?? 0) * 1000;
  const wait = authRejections >= PLAN_USAGE_AUTH_PARK_AFTER ? PLAN_USAGE_AUTH_PARK_MS : Math.max(backoff, retryAfterMs);
  // A 429 holds the unit for its whole backoff (PAN-6606); other failures keep only Retry-After,
  // so a saved key or source change (markPlanUsageDue) still reads at once.
  const hardWait = outcome.throttled ? Math.max(backoff, retryAfterMs) : retryAfterMs;
  return { failures, nextDueAt: nowMs + wait, retryNotBefore: nowMs + hardWait, authRejections };
}

// ─── Upstream reads ──────────────────────────────────────────────────────────

/** PAN-7396: a `RequestTimeLimitError`, so the network door counts a silent provider as unreachable. */
export class RequestTimeoutError extends RequestTimeLimitError {
  constructor(limitMs: number) {
    super('usage request', limitMs);
  }
}

/** Run `fn` with an abort after `timeoutMs` (10 s by default; AbortController + setTimeout, so fake timers drive it). */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs = PLAN_USAGE_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      const error = new RequestTimeoutError(timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(handle);
  }
}

/** A login that is gone or cannot report usage: forget its reading so nothing old is served. */
export function setNoUsage(record: AccountRecord, status: 'not_configured' | 'unavailable', error: string | null): void {
  record.status = status;
  record.error = error;
  // A missing login needs a sign-in; one turned off by usage access (an error is given) does not.
  record.needsSignIn = status === 'not_configured' && error === null;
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

/** Mark an account failed with a fixed message; 429 keeps the last good reading for 24 h. */
export function failAccount(record: AccountRecord, error: string, status = 0): void {
  record.status = 'error';
  record.error = error;
  record.needsSignIn = status === 401 || status === 403;
  record.keepGoodMs = status === 429 ? PLAN_USAGE_KEEP_GOOD_AFTER_429_MS : PLAN_USAGE_KEEP_GOOD_MS;
}

/** Who to name in an HTTP error: the provider company and the app whose sign-in it uses. */
export interface HttpErrorLabels {
  providerName: string;
  signInApp: string;
}

export function httpError(labels: HttpErrorLabels, status: number): string {
  if (status === 401 || status === 403) return `Sign-in expired — open ${labels.signInApp} to refresh it`;
  if (status === 429) return `Rate limited by ${labels.providerName}`;
  return `HTTP ${status} from provider`;
}

export function requestError(err: unknown): string {
  return err instanceof RequestTimeoutError || (err instanceof Error && err.name === 'AbortError')
    ? 'request timed out'
    : 'request failed';
}

// ─── Live readings ───────────────────────────────────────────────────────────

/**
 * Merge a live reading into a native account. Windows in `windows` replace
 * the same ids and every other window is kept. `checkedAt` advances (so the
 * snapshot changes) only when a window changed (D-19).
 *
 * PAN-8081: a window older than the stored one (`isOlderWindow`) is dropped:
 * an idle session redraws the percentages of its last response. `direct`
 * skips that rule, for a reading the provider answered just now, which may be
 * lower after a larger plan or a used reset credit.
 */
export function mergeLive(
  record: AccountRecord,
  windows: readonly PlanUsageWindow[],
  credits: PlanUsageCredits | null,
  source: PlanUsageSource,
  observedAt: number,
  direct = false,
): void {
  const prev = record.good?.windows ?? [];
  const newer = direct ? windows : windows.filter((window) =>
    !prev.some((entry) => entry.id === window.id && isOlderWindow(entry, window)));
  if (record.good !== null && !windowsChanged(prev, newer)) return;
  const byId = new Map(prev.map((window) => [window.id, window] as const));
  for (const window of newer) byId.set(window.id, window);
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
