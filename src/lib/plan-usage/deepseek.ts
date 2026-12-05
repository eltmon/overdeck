/**
 * plan-usage/deepseek.ts — the DeepSeek prepaid-balance collector (PAN-6055 WI-12).
 *
 * The key is only the one saved in the usage credential store as `deepseek`.
 * Request: `GET https://api.deepseek.com/user/balance` with a bearer key.
 * DeepSeek has no plan windows: each `balance_infos[]` entry (amounts are
 * numeric strings, per DeepSeek's public API docs) becomes one balance, in
 * the order returned.
 */

import type { PlanUsageBalance } from '@overdeck/contracts';

import {
  errorAccount,
  fetchJson,
  httpFailure,
  notConfigured,
  numberOf,
  okAccount,
  recordOf,
  thrownFailure,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';

export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const BASE: AccountBase = { key: 'deepseek:key', label: 'DeepSeek API key', plan: 'Prepaid', source: 'api' };

/** The balances in a balance body; null when it has no `balance_infos` list. */
export function parseDeepseekBalance(body: unknown): PlanUsageBalance[] | null {
  const infos = recordOf(body)?.['balance_infos'];
  if (!Array.isArray(infos)) return null;
  const balances: PlanUsageBalance[] = [];
  for (const entry of infos) {
    const info = recordOf(entry);
    const currency = info?.['currency'];
    const total = numberOf(info?.['total_balance']);
    if (typeof currency !== 'string' || total === null) continue;
    balances.push({
      currency,
      total,
      granted: numberOf(info?.['granted_balance']),
      toppedUp: numberOf(info?.['topped_up_balance']),
    });
  }
  return balances;
}

async function collectDeepseek(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const key = await ctx.readCredential('deepseek');
  if (key === null) return [notConfigured('deepseek', 'DeepSeek')];
  try {
    const reply = await fetchJson(ctx, DEEPSEEK_BALANCE_URL, { Authorization: `Bearer ${key}` });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(BASE, reply, { providerName: 'DeepSeek', rejected: 'DeepSeek key rejected' })];
    }
    const balances = parseDeepseekBalance(reply.body);
    return [balances ? okAccount(BASE, { windows: [], balances }) : errorAccount(BASE, 'unreadable usage response')];
  } catch (err) {
    return [thrownFailure(BASE, err)];
  }
}

export const deepseekCollector: PlanUsageCollector = {
  id: 'deepseek',
  collect: collectDeepseek,
};
