/**
 * plan-usage/collector.ts — the collector interface (PAN-6055, D-14).
 *
 * A collector turns one provider's credential and endpoint into accounts with
 * windows. It never refreshes a token, never writes a credential file and
 * never makes a model call. Everything it touches comes through the
 * `CollectorContext` the plan-usage service builds, so tests pass fakes for
 * `fetch`, `execFile` and the credential store. Errors are the fixed D-15
 * strings, never upstream body text.
 */

import type {
  PlanUsageBalance,
  PlanUsageCredits,
  PlanUsageSource,
  PlanUsageWindow,
} from '@overdeck/contracts';
import { parseRetryAfter } from './claude.js';
import type { PlanUsageConfig } from './config.js';
import type { UsageProviderId } from './providers.js';

/** The `fetch` call signature (the global `fetch` satisfies it; tests pass a spy). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CollectorContext {
  now: () => number;
  /** Aborts at 10 s. */
  signal: AbortSignal;
  fetch: FetchLike;
  /** The usage credential store (`credentials.ts`); null when nothing is saved. */
  readCredential: (id: string) => Promise<string | null>;
  /** 10 s timeout, 256 KiB output cap; rejects with ENOENT when the binary is missing. */
  execFile: (
    file: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  resolveBinary: (name: 'gh' | 'muse' | 'antigravity') => Promise<string | null>;
  home: string;
  config: PlanUsageConfig;
}

export interface CollectedAccount {
  key: string;
  label: string;
  email: string | null;
  plan: string | null;
  status: 'ok' | 'error' | 'unavailable' | 'not_configured';
  /** A D-15 fixed string. */
  error: string | null;
  /** 429 keeps the last good reading for 24 h. */
  httpStatus?: number;
  retryAfterSec?: number | null;
  source: PlanUsageSource | null;
  windows: PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  balances?: PlanUsageBalance[];
}

/**
 * A hub or HTTP source read failed as a whole; the message is the source's
 * fixed status error (D-15). A 429 carries its status (keep the last good
 * reading 24 h) and the source's Retry-After.
 */
export class SourceReadError extends Error {
  constructor(message: string, readonly httpStatus?: number, readonly retryAfterSec: number | null = null) {
    super(message);
  }
}

export interface PlanUsageCollector {
  id: UsageProviderId;
  collect(ctx: CollectorContext): Promise<CollectedAccount[]>;
}

/** One account keyed `<id>:native` that says the provider is not set up on this machine. */
export function notConfigured(id: UsageProviderId, label: string): CollectedAccount {
  return {
    key: `${id}:native`,
    label,
    email: null,
    plan: null,
    status: 'not_configured',
    error: null,
    source: null,
    windows: [],
    credits: null,
  };
}

const SESSION_MINUTES = 300;
const WEEKLY_MINUTES = 7 * 24 * 60;
const MONTHLY_MIN_MINUTES = 30 * 24 * 60;

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

/**
 * A window whose kind follows its length: 300 min → session, 10080 → weekly,
 * 43200 or more → monthly, anything else (or unknown) → pool.
 */
export function windowFromDuration(
  id: string,
  label: string,
  shortLabel: string,
  usedPercent: number,
  resetsAt: string | null,
  minutes: number | null,
): PlanUsageWindow {
  const kind = minutes === SESSION_MINUTES
    ? 'session'
    : minutes === WEEKLY_MINUTES
      ? 'weekly'
      : minutes !== null && minutes >= MONTHLY_MIN_MINUTES
        ? 'monthly'
        : 'pool';
  const percent = clampPercent(usedPercent);
  return {
    id,
    kind,
    label,
    shortLabel,
    usedPercent: percent,
    resetsAt,
    windowMinutes: minutes,
    modelScope: null,
    limitReached: percent >= 100,
  };
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** `used` as a percent of `limit` (numbers or numeric strings), clamped 0–100; null when either is unusable or limit ≤ 0. */
export function percentOf(used: unknown, limit: unknown): number | null {
  const u = toNumber(used);
  const l = toNumber(limit);
  if (u === null || l === null || l <= 0) return null;
  return clampPercent((u / l) * 100);
}

/** An ISO timestamp from epoch seconds, epoch milliseconds (> 1e12) or an ISO string; null otherwise. */
export function isoFromEpochOrIso(value: unknown): string | null {
  const epoch = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())
      ? Number(value)
      : null;
  if (epoch !== null) {
    if (!Number.isFinite(epoch)) return null;
    const date = new Date(epoch > 1e12 ? epoch : epoch * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

// ─── HTTP collectors ─────────────────────────────────────────────────────────

/** The identity fields of the account a collector is reading. */
export interface AccountBase {
  key: string;
  label: string;
  plan?: string | null;
  source: PlanUsageSource;
}

export interface HttpReply {
  status: number;
  retryAfterSec: number | null;
  body: unknown;
}

/** GET `url` as JSON under the context's abort signal; an unparseable body reads as null. */
export async function fetchJson(ctx: CollectorContext, url: string, headers: Record<string, string>): Promise<HttpReply> {
  // Redirects are refused so a redirect cannot carry a key or token to another host.
  const response = await ctx.fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: ctx.signal, redirect: 'error' });
  const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'), ctx.now());
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, retryAfterSec, body };
}

function account(base: AccountBase, fields: Partial<CollectedAccount>): CollectedAccount {
  return {
    key: base.key,
    label: base.label,
    email: null,
    plan: base.plan ?? null,
    status: 'ok',
    error: null,
    source: base.source,
    windows: [],
    credits: null,
    ...fields,
  };
}

export function okAccount(
  base: AccountBase,
  reading: { windows: PlanUsageWindow[]; credits?: PlanUsageCredits | null; balances?: PlanUsageBalance[] },
): CollectedAccount {
  return account(base, {
    windows: reading.windows,
    credits: reading.credits ?? null,
    ...(reading.balances ? { balances: reading.balances } : {}),
  });
}

export function errorAccount(
  base: AccountBase,
  error: string,
  extra: { httpStatus?: number; retryAfterSec?: number | null } = {},
): CollectedAccount {
  return account(base, { status: 'error', error, ...extra });
}

export function unavailableAccount(base: AccountBase, error: string): CollectedAccount {
  return account(base, { status: 'unavailable', error, source: null });
}

/**
 * A non-2xx reply as an error account: 401/403 → `rejected` (the provider's
 * sign-in or key message), 429 → "Rate limited by <provider>" with the
 * Retry-After, anything else → "HTTP <n> from provider".
 */
export function httpFailure(
  base: AccountBase,
  reply: HttpReply,
  messages: { providerName: string; rejected: string },
): CollectedAccount {
  if (reply.status === 401 || reply.status === 403) return errorAccount(base, messages.rejected, { httpStatus: reply.status });
  if (reply.status === 429) {
    return errorAccount(base, `Rate limited by ${messages.providerName}`, { httpStatus: 429, retryAfterSec: reply.retryAfterSec });
  }
  return errorAccount(base, `HTTP ${reply.status} from provider`, { httpStatus: reply.status });
}

/** A thrown request as an error account: abort → "request timed out", anything else → "request failed". */
export function thrownFailure(base: AccountBase, err: unknown): CollectedAccount {
  const timedOut = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
  return errorAccount(base, timedOut ? 'request timed out' : 'request failed');
}

/** A number, or a numeric string; null otherwise. */
export function numberOf(value: unknown): number | null {
  return toNumber(value);
}

/** The object at `value`, or null. */
export function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * A window named from its length: 300 min → "5-hour"/"5h" (id `session`),
 * 10080 → "Weekly"/"Wk" (`weekly`), 43200 or more → "Monthly"/"Mo"
 * (`monthly`), anything else → "<n>-day", "<n>-hour" or "<n>-minute"
 * (`pool:<minutes>m`).
 */
export function durationWindow(minutes: number, usedPercent: number, resetsAt: string | null): PlanUsageWindow {
  if (minutes === SESSION_MINUTES) return windowFromDuration('session', '5-hour', '5h', usedPercent, resetsAt, minutes);
  if (minutes === WEEKLY_MINUTES) return windowFromDuration('weekly', 'Weekly', 'Wk', usedPercent, resetsAt, minutes);
  if (minutes >= MONTHLY_MIN_MINUTES) return windowFromDuration('monthly', 'Monthly', 'Mo', usedPercent, resetsAt, minutes);
  const [count, unit, short] = minutes % 1440 === 0
    ? [minutes / 1440, 'day', 'd']
    : minutes % 60 === 0
      ? [minutes / 60, 'hour', 'h']
      : [minutes, 'minute', 'm'];
  return windowFromDuration(`pool:${minutes}m`, `${count}-${unit}`, `${count}${short}`, usedPercent, resetsAt, minutes);
}
