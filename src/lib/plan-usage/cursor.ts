/**
 * plan-usage/cursor.ts — the Cursor plan-usage collector (PAN-6055 WI-11).
 *
 * The token is only the one saved in the usage credential store as `cursor`
 * (the `WorkosCursorSessionToken` cookie value from cursor.com). Request:
 * `GET https://cursor.com/api/usage-summary` with that cookie.
 *
 * Mapping: every window resets at `billingCycleEnd`; `membershipType` is the
 * plan. Under `individualUsage.plan`: `totalPercentUsed` is the monthly
 * "Plan" window, `autoPercentUsed` the preferred "Cursor Models" pool and
 * `apiPercentUsed` the "Other Models" pool. `individualUsage.onDemand`, when
 * enabled with a positive limit, is the "On-demand" pool at `used / limit`.
 */

import type { PlanUsageWindow } from '@overdeck/contracts';

import {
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
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';

export const CURSOR_USAGE_URL = 'https://cursor.com/api/usage-summary';
const BASE: AccountBase = { key: 'cursor:key', label: 'Cursor session', source: 'api' };

function titleCase(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/** Plan and windows from a usage-summary body; null when it has no `individualUsage`. */
export function parseCursorUsage(body: unknown): { plan: string | null; windows: PlanUsageWindow[] } | null {
  const root = recordOf(body);
  const usage = recordOf(root?.['individualUsage']);
  if (!root || !usage) return null;
  const resetsAt = isoFromEpochOrIso(root['billingCycleEnd']);
  const plan = recordOf(usage['plan']) ?? {};
  const windows: PlanUsageWindow[] = [];
  const total = numberOf(plan['totalPercentUsed']);
  if (total !== null) windows.push(windowFromDuration('monthly', 'Plan', 'Plan', total, resetsAt, 43200));
  const auto = numberOf(plan['autoPercentUsed']);
  if (auto !== null) {
    windows.push({ ...windowFromDuration('pool:cursor-models', 'Cursor Models', 'Cursor', auto, resetsAt, null), preferred: true });
  }
  const api = numberOf(plan['apiPercentUsed']);
  if (api !== null) windows.push(windowFromDuration('pool:other-models', 'Other Models', 'Other', api, resetsAt, null));
  const onDemand = recordOf(usage['onDemand']);
  const limit = numberOf(onDemand?.['limit']);
  if (onDemand?.['enabled'] === true && limit !== null && limit > 0) {
    const percent = percentOf(onDemand['used'], limit);
    if (percent !== null) windows.push(windowFromDuration('pool:on-demand', 'On-demand', 'OD', percent, resetsAt, null));
  }
  const membership = root['membershipType'];
  return { plan: typeof membership === 'string' && membership !== '' ? titleCase(membership) : null, windows };
}

async function collectCursor(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const token = await ctx.readCredential('cursor');
  if (token === null) return [notConfigured('cursor', 'Cursor')];
  try {
    const reply = await fetchJson(ctx, CURSOR_USAGE_URL, { Cookie: `WorkosCursorSessionToken=${token}` });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(BASE, reply, { providerName: 'Cursor', rejected: 'Cursor key rejected' })];
    }
    const reading = parseCursorUsage(reply.body);
    if (!reading) return [errorAccount(BASE, 'unreadable usage response')];
    return [okAccount({ ...BASE, plan: reading.plan }, { windows: reading.windows })];
  } catch (err) {
    return [thrownFailure(BASE, err)];
  }
}

export const cursorCollector: PlanUsageCollector = {
  id: 'cursor',
  collect: collectCursor,
};
