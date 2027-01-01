/**
 * plan-usage/antigravity.ts — the Antigravity plan-usage row (PAN-6055 WI-13; PAN-6434 D8, D9).
 *
 * Antigravity's plan pools exist only when agy runs on the operator's Google sign-in (the
 * `google-sign-in` method). In that mode this collector runs agy's own `agy usage --json`
 * and shows both pools: "Gemini Models" as the 5-hour and weekly windows, and "Claude and
 * GPT models" as two pool windows. Rule R1: Overdeck never reads agy's credentials; it runs
 * only `agy login --status` (exit code) and `agy usage --json`.
 *
 * With a Gemini API key or Agent Platform, which have no plan limits, the row says so.
 */

import type { PlanUsageWindow } from '@overdeck/contracts';

import { agyCommandEnv, readAntigravityAuthStatus, withAgyCliLock } from '../antigravity-auth.js';
import {
  errorAccount,
  notConfigured,
  okAccount,
  unavailableAccount,
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';

export const ANTIGRAVITY_NO_LIMITS =
  'Antigravity is using a Gemini API key or Agent Platform, which have no plan limits. ' +
  'Sign in with Google in Settings → Providers → Google to use your Google AI plan.';

const BASE: AccountBase = { key: 'antigravity:native', label: 'Antigravity sign-in', source: 'cli' };

type Pool = 'gemini' | 'claude-gpt';
type Span = '5h' | 'weekly';

/** The four windows of D8, by pool and bucket window. */
function buildWindow(pool: Pool, span: Span, usedPercent: number, resetsAt: string | null): PlanUsageWindow {
  const minutes = span === '5h' ? 300 : 10080;
  if (pool === 'gemini') {
    return span === '5h'
      ? windowFromDuration('session', '5-hour', '5h', usedPercent, resetsAt, minutes)
      : windowFromDuration('weekly', 'Weekly', 'Wk', usedPercent, resetsAt, minutes);
  }
  const window = span === '5h'
    ? windowFromDuration('pool:claude-gpt-5h', 'Claude and GPT · 5-hour', 'C+G 5h', usedPercent, resetsAt, minutes)
    : windowFromDuration('pool:claude-gpt-weekly', 'Claude and GPT · Weekly', 'C+G Wk', usedPercent, resetsAt, minutes);
  return { ...window, kind: 'pool' };
}

function poolOf(groupName: string): Pool | null {
  if (/gemini/i.test(groupName)) return 'gemini';
  if (/claude|gpt/i.test(groupName)) return 'claude-gpt';
  return null;
}

function resetOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** `command.data.groups[].buckets[]`; null when the body has no groups array. */
function parseStructured(body: Record<string, unknown>): PlanUsageWindow[] | null {
  const groups = record(record(body['command'])?.['data'])?.['groups'];
  if (!Array.isArray(groups)) return null;
  const windows: PlanUsageWindow[] = [];
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    const pool = typeof group?.['name'] === 'string' ? poolOf(group['name']) : null;
    if (!pool || !Array.isArray(group?.['buckets'])) continue;
    for (const rawBucket of group['buckets']) {
      const bucket = record(rawBucket);
      const span = bucket?.['window'];
      const remaining = bucket?.['remaining_fraction'];
      if ((span !== '5h' && span !== 'weekly') || typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
      windows.push(buildWindow(pool, span, (1 - remaining) * 100, resetOf(bucket?.['reset_time'])));
    }
  }
  return windows;
}

/** TSV rows `<group>\t<bucket name>\t<NN%>\t<reset ISO or empty>`; null when no row parses. */
function parseTsv(response: unknown): PlanUsageWindow[] | null {
  if (typeof response !== 'string') return null;
  const windows: PlanUsageWindow[] = [];
  for (const line of response.split('\n')) {
    const [group = '', name = '', percent = '', reset] = line.split('\t');
    const pool = poolOf(group);
    const span: Span | null = /five hour/i.test(name) ? '5h' : /weekly/i.test(name) ? 'weekly' : null;
    const remaining = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(percent);
    if (!pool || !span || !remaining) continue;
    windows.push(buildWindow(pool, span, 100 - Number(remaining[1]), resetOf(reset)));
  }
  return windows.length > 0 ? windows : null;
}

/** The plan windows in an `agy usage --json` body (D8): structured groups first, else the TSV rows. */
export function parseAntigravityUsage(body: unknown): PlanUsageWindow[] | null {
  const root = record(body);
  if (!root) return null;
  return parseStructured(root) ?? parseTsv(root['response']);
}

async function collectAntigravity(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const bin = await ctx.resolveBinary('antigravity');
  if (bin === null) return [notConfigured('antigravity', 'Antigravity')];
  const status = await readAntigravityAuthStatus({
    binaryPath: bin,
    checkSignIn: async () => (await withAgyCliLock(async () => ctx.execFile(bin, ['login', '--status'], await agyCommandEnv())).catch(() => ({ code: 1 }))).code === 0,
  });
  // Same account key, but not labeled as a sign-in: this machine is not using one.
  if (status.method !== 'google-sign-in') return [unavailableAccount({ ...BASE, label: 'Antigravity' }, ANTIGRAVITY_NO_LIMITS)];

  const usage = await withAgyCliLock(async () => ctx.execFile(bin, ['usage', '--json'], await agyCommandEnv())).catch(() => null);
  if (!usage || usage.code !== 0) return [errorAccount(BASE, 'agy usage failed')];
  let body: unknown;
  try {
    body = JSON.parse(usage.stdout);
  } catch {
    return [errorAccount(BASE, 'unreadable usage response')];
  }
  const windows = parseAntigravityUsage(body);
  return windows ? [okAccount(BASE, { windows })] : [errorAccount(BASE, 'unreadable usage response')];
}

export const antigravityCollector: PlanUsageCollector = {
  id: 'antigravity',
  collect: collectAntigravity,
};
