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
import type { PlanUsageConfig } from './config.js';
import type { UsageProviderId } from './providers.js';

export interface CollectorContext {
  now: () => number;
  /** Aborts at 10 s. */
  signal: AbortSignal;
  fetch: typeof fetch;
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
