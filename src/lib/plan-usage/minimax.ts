/**
 * plan-usage/minimax.ts — the MiniMax Coding Plan plan-usage collector (PAN-6055 WI-12).
 *
 * Key order (D-2): the usage credential store `minimax`, then
 * `api_keys.minimax`. Request:
 * `GET https://api.minimax.io/v1/api/openplatform/coding_plan/remains` with a
 * bearer key. `base_resp.status_code` 2062 means the key has no Coding Plan.
 *
 * Mapping, from the first `model_remains[]` entry: the interval window is
 * `current_interval_usage_count / current_interval_total_count`, resetting at
 * `end_time` (epoch ms) and lasting `end_time − start_time`; the weekly
 * window is `current_weekly_usage_count / current_weekly_total_count`,
 * resetting at `weekly_end_time`. Checkpoint CP-6: if a live Coding Plan
 * shows these counts are remaining rather than used requests, invert them.
 */

import type { PlanUsageWindow } from '@overdeck/contracts';

import {
  durationWindow,
  errorAccount,
  fetchJson,
  httpFailure,
  isoFromEpochOrIso,
  notConfigured,
  numberOf,
  okAccount,
  percentOf,
  recordOf,
  thrownFailure,
  unavailableAccount,
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';
import { configApiKey } from './config-keys.js';

export const MINIMAX_REMAINS_URL = 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains';
const NO_PLAN_STATUS = 2062;
const BASE: AccountBase = { key: 'minimax:key', label: 'MiniMax API key', plan: 'Coding Plan', source: 'api' };

/** The windows in a remains body; null when it has no `model_remains` entry. */
export function parseMinimaxRemains(body: unknown): { windows: PlanUsageWindow[] } | null {
  const remains = recordOf(body)?.['model_remains'];
  const entry = Array.isArray(remains) ? recordOf(remains[0]) : null;
  if (!entry) return null;
  const windows: PlanUsageWindow[] = [];
  const interval = percentOf(entry['current_interval_usage_count'], entry['current_interval_total_count']);
  if (interval !== null) {
    const start = numberOf(entry['start_time']);
    const end = numberOf(entry['end_time']);
    const minutes = start !== null && end !== null && end > start ? Math.round((end - start) / 60_000) : null;
    const resetsAt = isoFromEpochOrIso(entry['end_time']);
    windows.push(minutes === null
      ? windowFromDuration('session', 'Session', 'Sess', interval, resetsAt, null)
      : durationWindow(minutes, interval, resetsAt));
  }
  const weekly = percentOf(entry['current_weekly_usage_count'], entry['current_weekly_total_count']);
  if (weekly !== null) {
    windows.push(windowFromDuration('weekly', 'Weekly', 'Wk', weekly, isoFromEpochOrIso(entry['weekly_end_time']), 10080));
  }
  return { windows };
}

async function collectMinimax(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const key = (await ctx.readCredential('minimax')) ?? configApiKey('minimax');
  if (key === null) return [notConfigured('minimax', 'MiniMax')];
  try {
    const reply = await fetchJson(ctx, MINIMAX_REMAINS_URL, { Authorization: `Bearer ${key}` });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(BASE, reply, { providerName: 'MiniMax', rejected: 'MiniMax key rejected' })];
    }
    const status = numberOf(recordOf(recordOf(reply.body)?.['base_resp'])?.['status_code']);
    if (status === NO_PLAN_STATUS) return [unavailableAccount(BASE, 'No MiniMax Coding Plan on this key')];
    if (status !== null && status !== 0) return [errorAccount(BASE, 'unreadable usage response')];
    const reading = parseMinimaxRemains(reply.body);
    return [reading ? okAccount(BASE, reading) : errorAccount(BASE, 'unreadable usage response')];
  } catch (err) {
    return [thrownFailure(BASE, err)];
  }
}

export const minimaxCollector: PlanUsageCollector = {
  id: 'minimax',
  collect: collectMinimax,
};
