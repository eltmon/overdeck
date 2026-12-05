/**
 * plan-usage/claude.ts — Claude plan-usage parsers and client (PAN-6054).
 *
 * Parses the Anthropic OAuth usage body (`GET /api/oauth/usage`, the same
 * body for the native Claude Code login and for CLIProxy pool logins) and the
 * statusline live drop (`rate_limits` from Claude Code's statusline stdin)
 * into contract windows, credits and the weekly breakdown.
 *
 * Leaf module: imports only `@overdeck/contracts` types and built-ins. The
 * token is read by `readClaudeOAuthToken` in `../claude-auth.ts`; this module
 * never stores, logs or returns it.
 */

import type { PlanUsageBreakdownRow, PlanUsageCredits, PlanUsageWindow } from '@overdeck/contracts';

export const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const CLAUDE_USAGE_USER_AGENT = 'claude-code/2.1.273';

const SESSION_MINUTES = 300;
const WEEKLY_MINUTES = 10_080;
const MONTHLY_MINUTES = 43_200;
const EXHAUSTED_PERCENT = 99.5;

/** `seven_day_<x>` keys that are not model-scoped weekly windows. */
const NON_MODEL_SEVEN_DAY_KEYS = new Set(['seven_day_oauth_apps', 'seven_day_cowork', 'seven_day_breakdown']);

export interface ClaudeUsageReading {
  windows: PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  breakdown: PlanUsageBreakdownRow[];
  limitReached: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Keep one decimal. */
function percent(value: number): number {
  return Math.round(value * 10) / 10;
}

function titleCase(value: string): string {
  return value
    .split(/[\s_]+/)
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/** ISO strings are kept; epoch seconds (< 1e12) and epoch milliseconds become ISO. */
function normalizeResetsAt(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value;
  const n = numberOrNull(value);
  if (n === null) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

function sessionWindow(usedPercent: number, resetsAt: string | null, limitReached: boolean): PlanUsageWindow {
  return {
    id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h',
    usedPercent: percent(usedPercent), resetsAt, windowMinutes: SESSION_MINUTES, modelScope: null, limitReached,
  };
}

function weeklyWindow(usedPercent: number, resetsAt: string | null, limitReached: boolean): PlanUsageWindow {
  return {
    id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk',
    usedPercent: percent(usedPercent), resetsAt, windowMinutes: WEEKLY_MINUTES, modelScope: null, limitReached,
  };
}

function scopedWindow(model: string, usedPercent: number, resetsAt: string | null, limitReached: boolean): PlanUsageWindow {
  return {
    id: `scoped:${model.toLowerCase()}`, kind: 'scoped', label: `Weekly · ${model}`, shortLabel: model,
    usedPercent: percent(usedPercent), resetsAt, windowMinutes: WEEKLY_MINUTES, modelScope: model, limitReached,
  };
}

/** Rule 1: windows from `limits[]`. */
function windowsFromLimits(limits: unknown): PlanUsageWindow[] {
  if (!Array.isArray(limits)) return [];
  const windows: PlanUsageWindow[] = [];
  for (const entry of limits) {
    if (!isRecord(entry)) continue;
    const kind = stringOrNull(entry.kind);
    const used = numberOrNull(entry.percent_precise) ?? numberOrNull(entry.percent);
    if (kind === null || used === null) continue;
    const resetsAt = normalizeResetsAt(entry.resets_at);
    const limitReached = entry.severity === 'critical' && used >= EXHAUSTED_PERCENT;
    const model = isRecord(entry.scope) && isRecord(entry.scope.model)
      ? stringOrNull(entry.scope.model.display_name)
      : null;
    if (kind === 'session') windows.push(sessionWindow(used, resetsAt, limitReached));
    else if (kind === 'weekly_all') windows.push(weeklyWindow(used, resetsAt, limitReached));
    else if (kind === 'weekly_scoped' && model !== null) windows.push(scopedWindow(model, used, resetsAt, limitReached));
    else {
      const label = titleCase(kind);
      windows.push({
        id: `pool:${kind}`, kind: 'pool', label, shortLabel: label,
        usedPercent: percent(used), resetsAt, windowMinutes: null, modelScope: null, limitReached,
      });
    }
  }
  return windows;
}

/** `{ utilization, resets_at }` → `[used, resetsAt]`, or null. */
function utilizationOf(raw: unknown): [number, string | null] | null {
  if (!isRecord(raw)) return null;
  const used = numberOrNull(raw.utilization);
  return used === null ? null : [used, normalizeResetsAt(raw.resets_at)];
}

/** `{ amount_minor, exponent, currency }` → major units. */
function minorAmount(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const minor = numberOrNull(raw.amount_minor);
  if (minor === null) return null;
  return minor / 10 ** (numberOrNull(raw.exponent) ?? 2);
}

/** Rule 4: credits from `spend`, else from `extra_usage`. */
function creditsFrom(body: Record<string, unknown>): PlanUsageCredits | null {
  const spend = body.spend;
  if (isRecord(spend)) {
    return {
      title: 'Usage credits',
      enabled: spend.enabled === true,
      currency: isRecord(spend.used) ? stringOrNull(spend.used.currency) : null,
      used: minorAmount(spend.used),
      limit: minorAmount(spend.limit),
      balance: minorAmount(spend.balance),
      unlimited: false,
      percent: numberOrNull(spend.percent),
    };
  }
  const extra = body.extra_usage;
  if (isRecord(extra)) {
    const scale = 10 ** (numberOrNull(extra.decimal_places) ?? 2);
    const used = numberOrNull(extra.used_credits);
    const limit = numberOrNull(extra.monthly_limit);
    return {
      title: 'Usage credits',
      enabled: extra.is_enabled === true,
      currency: stringOrNull(extra.currency),
      used: used === null ? null : used / scale,
      limit: limit === null ? null : limit / scale,
      balance: null,
      unlimited: false,
      percent: numberOrNull(extra.utilization),
    };
  }
  return null;
}

function breakdownFrom(raw: unknown): PlanUsageBreakdownRow[] {
  if (!isRecord(raw) || !Array.isArray(raw.rows)) return [];
  const rows: PlanUsageBreakdownRow[] = [];
  for (const row of raw.rows) {
    if (!isRecord(row)) continue;
    const key = stringOrNull(row.key);
    const percentOfLimit = numberOrNull(row.percent_of_limit);
    if (key === null || percentOfLimit === null) continue;
    rows.push({ key, label: stringOrNull(row.display_name) ?? titleCase(key), percentOfLimit });
  }
  return rows;
}

function reachedAny(windows: readonly PlanUsageWindow[]): boolean {
  return windows.some((window) => window.limitReached || window.usedPercent >= 100);
}

/** Parse the Anthropic OAuth usage body. Null when the body is not an object. */
export function parseClaudeOAuthUsage(body: unknown, _nowMs: number): ClaudeUsageReading | null {
  if (!isRecord(body)) return null;
  const windows = windowsFromLimits(body.limits);

  // Rule 2: the flat 5-hour and 7-day objects fill in only what limits[] lacks.
  const hasKind = (kind: PlanUsageWindow['kind']) => windows.some((window) => window.kind === kind);
  const fiveHour = utilizationOf(body.five_hour);
  if (fiveHour && !hasKind('session')) windows.push(sessionWindow(fiveHour[0], fiveHour[1], fiveHour[0] >= 100));
  const sevenDay = utilizationOf(body.seven_day);
  if (sevenDay && !hasKind('weekly')) windows.push(weeklyWindow(sevenDay[0], sevenDay[1], sevenDay[0] >= 100));

  // Rule 3: seven_day_<model> objects become scoped windows unless limits[] had that model.
  for (const [key, raw] of Object.entries(body)) {
    if (!key.startsWith('seven_day_') || NON_MODEL_SEVEN_DAY_KEYS.has(key)) continue;
    const reading = utilizationOf(raw);
    if (!reading) continue;
    const model = titleCase(key.slice('seven_day_'.length));
    const exists = windows.some((window) => window.kind === 'scoped' && window.modelScope?.toLowerCase() === model.toLowerCase());
    if (!exists) windows.push(scopedWindow(model, reading[0], reading[1], reading[0] >= 100));
  }

  const credits = creditsFrom(body);

  // Rule 5: an enterprise login with only a spend limit shows a monthly window.
  if (!hasKind('session') && !hasKind('weekly') && credits !== null && credits.limit !== null) {
    const used = credits.percent ?? (credits.limit > 0 && credits.used !== null ? (credits.used / credits.limit) * 100 : null);
    if (used !== null) {
      windows.push({
        id: 'monthly', kind: 'monthly', label: 'Monthly spend', shortLabel: 'Mo',
        usedPercent: percent(used), resetsAt: null, windowMinutes: MONTHLY_MINUTES, modelScope: null,
        limitReached: used >= 100,
      });
    }
  }

  return { windows, credits, breakdown: breakdownFrom(body.seven_day_breakdown), limitReached: reachedAny(windows) };
}

/**
 * Parse the statusline live drop: Claude Code's statusline stdin
 * `rate_limits` object (`five_hour`/`seven_day` `{ used_percentage, resets_at }`
 * with epoch-second resets, optional `spend_limit`). Null without a window.
 */
export function parseClaudeStatuslineDrop(raw: unknown): ClaudeUsageReading | null {
  if (!isRecord(raw)) return null;
  const windows: PlanUsageWindow[] = [];
  const read = (value: unknown): [number, string | null] | null => {
    if (!isRecord(value)) return null;
    const used = numberOrNull(value.used_percentage);
    return used === null ? null : [used, normalizeResetsAt(value.resets_at)];
  };
  const fiveHour = read(raw.five_hour);
  if (fiveHour) windows.push(sessionWindow(fiveHour[0], fiveHour[1], fiveHour[0] >= 100));
  const sevenDay = read(raw.seven_day);
  if (sevenDay) windows.push(weeklyWindow(sevenDay[0], sevenDay[1], sevenDay[0] >= 100));
  if (windows.length === 0) return null;

  let credits: PlanUsageCredits | null = null;
  if (isRecord(raw.spend_limit)) {
    const usedUsd = numberOrNull(raw.spend_limit.used_usd);
    credits = {
      title: 'Usage credits',
      enabled: true,
      currency: usedUsd !== null ? 'USD' : null,
      used: usedUsd,
      limit: numberOrNull(raw.spend_limit.limit_usd),
      balance: null,
      unlimited: false,
      percent: numberOrNull(raw.spend_limit.used_percentage),
    };
  }
  return { windows, credits, breakdown: [], limitReached: reachedAny(windows) };
}

/** `Retry-After` as integer seconds or an HTTP-date → seconds from now. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null || value.trim() === '') return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/**
 * GET the OAuth usage body with the native token. The caller owns the
 * timeout through `signal`. A network error or abort rejects; a non-JSON
 * body resolves with `body: null`.
 */
export async function fetchClaudeUsage(
  token: string,
  signal: AbortSignal,
): Promise<{ status: number; retryAfterSec: number | null; body: unknown }> {
  const response = await fetch(CLAUDE_OAUTH_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': CLAUDE_USAGE_USER_AGENT,
      Accept: 'application/json',
    },
    signal,
  });
  const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'), Date.now());
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, retryAfterSec, body };
}

/** D-13: Claude plan label from the credential's `subscriptionType` and `rateLimitTier`. */
export function claudePlanLabel(
  subscriptionType: string | null,
  rateLimitTier: string | null,
): { plan: string | null; planLong: string | null } {
  let plan: string | null = null;
  if (rateLimitTier?.endsWith('claude_max_20x')) plan = 'Max 20x';
  else if (rateLimitTier?.endsWith('claude_max_5x')) plan = 'Max 5x';
  else if (subscriptionType) plan = titleCase(subscriptionType);
  return { plan, planLong: plan === null ? null : `Claude ${plan}` };
}
