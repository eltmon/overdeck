/**
 * plan-usage/codex.ts — every Codex plan-usage shape (PAN-6054).
 *
 * Three sources describe the same ChatGPT plan windows:
 *   - `GET /backend-api/wham/usage` (snake_case, `rate_limit.primary_window`),
 *     for the native login and for CLIProxy pool logins;
 *   - the Codex app-server `account/rateLimits/updated` notification
 *     (camelCase `RateLimitSnapshot`, sparse: merge, never clear);
 *   - the `token_count` records of a live rollout (snake_case `rate_limits`).
 * Windows are classified by duration, not by slot name.
 *
 * Reads `~/.codex/auth.json` with fs/promises and never writes it. The token
 * goes only into the request header; it is never stored, logged or returned
 * beyond the caller that sends it.
 */

import { open, readFile } from 'fs/promises';
import type { PlanUsageCredits, PlanUsageWindow } from '@overdeck/contracts';
import { decodeJwtPayload } from '../cliproxy.js';
import { getNativeCodexAuthPath } from '../codex-auth.js';
import { parseRetryAfter } from './claude.js';
import { networkFetch } from '../network/outbound.js';

export const CODEX_WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

const ROLLOUT_TAIL_BYTES = 131_072;
const MONTHLY_MINUTES = 43_200;

export interface CodexUsageReading {
  windows: PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  /** D-13 display label ("Pro 200"); null when the source did not say. */
  plan: string | null;
  limitReached: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function percent(value: number): number {
  return Math.round(value * 10) / 10;
}

function epochSecondsToIso(value: unknown): string | null {
  const n = numberOrNull(value);
  return n === null ? null : new Date(n * 1000).toISOString();
}

/** Classify a window by its duration; an unknown duration falls back to the slot. */
export function classifyCodexWindow(
  minutes: number | null,
  slot: 'primary' | 'secondary',
): { kind: PlanUsageWindow['kind']; label: string; shortLabel: string; id: string } {
  if (minutes !== null && Math.abs(minutes - 300) <= 1) return { kind: 'session', label: '5-hour', shortLabel: '5h', id: 'session' };
  if (minutes !== null && Math.abs(minutes - 10_080) <= 1) return { kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', id: 'weekly' };
  if (minutes !== null && minutes >= MONTHLY_MINUTES) return { kind: 'monthly', label: 'Monthly', shortLabel: 'Mo', id: 'monthly' };
  return slot === 'primary'
    ? { kind: 'session', label: '5-hour', shortLabel: '5h', id: 'session' }
    : { kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', id: 'weekly' };
}

function window(
  slot: 'primary' | 'secondary',
  usedPercent: number,
  minutes: number | null,
  resetsAt: string | null,
): PlanUsageWindow {
  const cls = classifyCodexWindow(minutes, slot);
  return {
    id: cls.id, kind: cls.kind, label: cls.label, shortLabel: cls.shortLabel,
    usedPercent: percent(usedPercent), resetsAt, windowMinutes: minutes, modelScope: null,
    limitReached: usedPercent >= 100,
  };
}

/** T20: an individual (spend-control) credit limit becomes a monthly window. */
function creditLimitWindow(raw: unknown): PlanUsageWindow | null {
  if (!isRecord(raw)) return null;
  const remaining = numberOrNull(raw.remainingPercent) ?? numberOrNull(raw.remaining_percent);
  const used = numberOrNull(raw.used_percent) ?? numberOrNull(raw.usedPercent) ?? (remaining === null ? null : 100 - remaining);
  if (used === null) return null;
  return {
    id: 'monthly', kind: 'monthly', label: 'Monthly credit limit', shortLabel: 'Mo',
    usedPercent: percent(used), resetsAt: epochSecondsToIso(raw.resetsAt ?? raw.resets_at ?? raw.reset_at),
    windowMinutes: MONTHLY_MINUTES, modelScope: null, limitReached: used >= 100,
  };
}

/** `{ has_credits | hasCredits, unlimited, balance }` → contract credits. */
function creditsFrom(raw: unknown): PlanUsageCredits | null {
  if (!isRecord(raw)) return null;
  const hasCredits = raw.has_credits === true || raw.hasCredits === true;
  const unlimited = raw.unlimited === true;
  return {
    title: 'Credits',
    enabled: hasCredits || unlimited,
    currency: null,
    used: null,
    limit: null,
    balance: numberOrNull(raw.balance),
    unlimited,
    percent: null,
  };
}

function withoutDuplicateIds(windows: PlanUsageWindow[]): PlanUsageWindow[] {
  const seen = new Set<string>();
  return windows.filter((w) => (seen.has(w.id) ? false : (seen.add(w.id), true)));
}

function finish(
  windows: Array<PlanUsageWindow | null>,
  credits: PlanUsageCredits | null,
  planType: string | null,
  reachedFlag: boolean,
): CodexUsageReading {
  const list = withoutDuplicateIds(windows.filter((w): w is PlanUsageWindow => w !== null))
    .map((w) => (reachedFlag && w.usedPercent >= 100 ? { ...w, limitReached: true } : w));
  return {
    windows: list,
    credits,
    plan: planType === null ? null : codexPlanLabel(planType).plan,
    limitReached: reachedFlag || list.some((w) => w.limitReached),
  };
}

/** `GET /backend-api/wham/usage` body. */
export function parseCodexWhamUsage(body: unknown): CodexUsageReading | null {
  if (!isRecord(body)) return null;
  const rateLimit = isRecord(body.rate_limit) ? body.rate_limit : {};
  const read = (raw: unknown, slot: 'primary' | 'secondary'): PlanUsageWindow | null => {
    if (!isRecord(raw)) return null;
    const used = numberOrNull(raw.used_percent);
    if (used === null) return null;
    const seconds = numberOrNull(raw.limit_window_seconds);
    return window(slot, used, seconds === null ? null : Math.round(seconds / 60), epochSecondsToIso(raw.reset_at));
  };
  return finish(
    [
      read(rateLimit.primary_window, 'primary'),
      read(rateLimit.secondary_window, 'secondary'),
      creditLimitWindow(body.individual_limit ?? body.spend_control),
    ],
    creditsFrom(body.credits),
    stringOrNull(body.plan_type),
    rateLimit.limit_reached === true || rateLimit.allowed === false,
  );
}

/** App-server `RateLimitSnapshot` (the `rateLimits` of `account/rateLimits/updated`). */
export function parseCodexRateLimitSnapshot(raw: unknown): CodexUsageReading | null {
  if (!isRecord(raw)) return null;
  const snapshot = isRecord(raw.rateLimits) ? raw.rateLimits : raw;
  const read = (value: unknown, slot: 'primary' | 'secondary'): PlanUsageWindow | null => {
    if (!isRecord(value)) return null;
    const used = numberOrNull(value.usedPercent);
    if (used === null) return null;
    return window(slot, used, numberOrNull(value.windowDurationMins), epochSecondsToIso(value.resetsAt));
  };
  return finish(
    [read(snapshot.primary, 'primary'), read(snapshot.secondary, 'secondary'), creditLimitWindow(snapshot.individualLimit)],
    creditsFrom(snapshot.credits),
    stringOrNull(snapshot.planType),
    stringOrNull(snapshot.rateLimitReachedType) !== null,
  );
}

/** Rollout `rate_limits` (snake_case). Accepts the rollout line, its payload, or the `rate_limits` object. */
export function parseCodexRolloutRateLimits(record: unknown): CodexUsageReading | null {
  if (!isRecord(record)) return null;
  let limits: unknown = record;
  if (isRecord(record.payload) && isRecord(record.payload.rate_limits)) limits = record.payload.rate_limits;
  else if (isRecord(record.rate_limits)) limits = record.rate_limits;
  if (!isRecord(limits)) return null;
  const read = (value: unknown, slot: 'primary' | 'secondary'): PlanUsageWindow | null => {
    if (!isRecord(value)) return null;
    const used = numberOrNull(value.used_percent);
    if (used === null) return null;
    return window(slot, used, numberOrNull(value.window_minutes), epochSecondsToIso(value.resets_at));
  };
  const primary = read(limits.primary, 'primary');
  const secondary = read(limits.secondary, 'secondary');
  if (primary === null && secondary === null) return null;
  return finish(
    [primary, secondary, creditLimitWindow(limits.individual_limit)],
    creditsFrom(limits.credits),
    stringOrNull(limits.plan_type),
    stringOrNull(limits.rate_limit_reached_type) !== null,
  );
}

/**
 * Sparse merge for app-server updates: a window in `next` replaces the same
 * id, windows absent from `next` and a null `plan`/`credits` keep `prev`.
 */
export function mergeCodexReading(prev: CodexUsageReading | null, next: CodexUsageReading): CodexUsageReading {
  if (prev === null) return next;
  const byId = new Map(prev.windows.map((w) => [w.id, w] as const));
  for (const w of next.windows) byId.set(w.id, w);
  const windows = [...byId.values()];
  return {
    windows,
    credits: next.credits ?? prev.credits,
    plan: next.plan ?? prev.plan,
    limitReached: next.limitReached || windows.some((w) => w.limitReached),
  };
}

/** The last `ROLLOUT_TAIL_BYTES` of a file, or null when it cannot be read. */
async function readTail(path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, ROLLOUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The newest `token_count` rate-limit reading across live rollouts. Reads a
 * fixed 128 KiB tail of each file and scans its lines from the end.
 */
export async function readNewestRolloutRateLimits(
  paths: readonly string[],
): Promise<{ reading: CodexUsageReading; observedAt: string } | null> {
  let newest: { reading: CodexUsageReading; observedAt: string; ms: number } | null = null;
  for (const path of paths) {
    const tail = await readTail(path);
    if (tail === null) continue;
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (!line.includes('"rate_limits"')) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(record) || !isRecord(record.payload) || record.payload.type !== 'token_count') continue;
      const reading = parseCodexRolloutRateLimits(record);
      const observedAt = stringOrNull(record.timestamp);
      if (!reading || observedAt === null) continue;
      const ms = Date.parse(observedAt);
      if (!Number.isNaN(ms) && (newest === null || ms > newest.ms)) newest = { reading, observedAt, ms };
      break;
    }
  }
  return newest === null ? null : { reading: newest.reading, observedAt: newest.observedAt };
}

/**
 * GET the wham usage body with the native token. The caller owns the timeout
 * through `signal`. A network error or abort rejects; a non-JSON body
 * resolves with `body: null`.
 */
export async function fetchCodexUsage(
  token: string,
  accountId: string | null,
  signal: AbortSignal,
): Promise<{ status: number; retryAfterSec: number | null; body: unknown }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'OpenAI-Beta': 'codex-1',
    Originator: 'Codex Desktop',
    Accept: 'application/json',
  };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  const response = await networkFetch(CODEX_WHAM_USAGE_URL, { headers, signal });
  const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'), Date.now());
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, retryAfterSec, body };
}

export type NativeCodexToken =
  | { mode: 'oauth'; accessToken: string; accountId: string | null; email: string | null }
  | { mode: 'api-key' };

/** The ChatGPT account id from the id_token claims (nested auth claim or flat key). */
function accountIdFromClaims(claims: Record<string, unknown> | null): string | null {
  if (!claims) return null;
  const auth = claims['https://api.openai.com/auth'];
  if (isRecord(auth)) {
    const nested = stringOrNull(auth.chatgpt_account_id);
    if (nested) return nested;
  }
  return stringOrNull(claims['https://api.openai.com/auth.chatgpt_account_id']);
}

/**
 * The native Codex login from `~/.codex/auth.json`. Null when the file is
 * missing, unreadable or holds neither OAuth tokens nor an API key.
 */
export async function readNativeCodexToken(): Promise<NativeCodexToken | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(getNativeCodexAuthPath(), 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const tokens = isRecord(parsed.tokens) ? parsed.tokens : {};
  const accessToken = stringOrNull(tokens.access_token);
  if (accessToken) {
    const idToken = stringOrNull(tokens.id_token);
    const claims = idToken ? decodeJwtPayload(idToken) : null;
    return {
      mode: 'oauth',
      accessToken,
      accountId: stringOrNull(tokens.account_id) ?? accountIdFromClaims(claims),
      email: claims ? stringOrNull(claims.email) : null,
    };
  }
  if (stringOrNull(parsed.OPENAI_API_KEY)) return { mode: 'api-key' };
  return null;
}

/** D-13: Codex plan label from `plan_type`. */
export function codexPlanLabel(planType: string | null): { plan: string | null; planLong: string | null } {
  if (planType === null || planType === '') return { plan: null, planLong: null };
  const type = planType.toLowerCase();
  let plan = 'ChatGPT';
  if (type === 'free') plan = 'Free';
  else if (type === 'go') plan = 'Go';
  else if (type === 'plus') plan = 'Plus';
  else if (type === 'pro') plan = 'Pro 200';
  else if (type === 'prolite') plan = 'Pro 100';
  else if (type === 'promax') plan = 'Pro 500';
  else if (type === 'business' || type === 'team' || type.startsWith('self_serve_business')) plan = 'Business';
  else if (type.startsWith('enterprise')) plan = 'Enterprise';
  else if (type.startsWith('edu')) plan = 'Edu';
  return { plan, planLong: plan === 'ChatGPT' ? 'ChatGPT' : `ChatGPT ${plan}` };
}
