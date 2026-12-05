/**
 * plan-usage/zai.ts — the z.ai GLM Coding Plan plan-usage collector (PAN-6055 WI-8).
 *
 * Key order (D-2): the usage credential store `zai`, then `api_keys.zai`.
 * Host from `usage.zai_site`: `z.ai` → `https://api.z.ai`, `bigmodel` →
 * `https://open.bigmodel.cn`. Request:
 * `GET <host>/api/monitor/usage/quota/limit` with the raw key in
 * `Authorization` (no `Bearer`; probed during planning). A 200 body with
 * `success: false` and `code: 500` means the key has no GLM Coding Plan.
 *
 * Mapping: each `data.limits[]` entry of type `TOKENS_LIMIT` is a window whose
 * length comes from `unit`/`number` (3 = hours, 4 = days, 5 = months,
 * 6 = weeks; any other unit is a "Tokens" pool); `TIME_LIMIT` is the monthly
 * "MCP calls" window. Used percent is `percentage`, else
 * `currentValue / usage`.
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

const HOSTS = { 'z.ai': 'https://api.z.ai', bigmodel: 'https://open.bigmodel.cn' } as const;
const QUOTA_PATH = '/api/monitor/usage/quota/limit';
const PLAN = 'GLM Coding Plan';

export function zaiQuotaUrl(site: keyof typeof HOSTS): string {
  return `${HOSTS[site]}${QUOTA_PATH}`;
}

/** Window minutes for a TOKENS_LIMIT `unit` and `number`; null for an unknown unit. */
function minutesOf(unit: number | null, count: number | null): number | null {
  if (unit === null || count === null || count <= 0) return null;
  if (unit === 3) return count * 60;
  if (unit === 4) return count * 1440;
  if (unit === 5) return count * 43200;
  if (unit === 6) return count * 10080;
  return null;
}

function percentFor(limit: Record<string, unknown>): number | null {
  return numberOf(limit['percentage']) ?? percentOf(limit['currentValue'], limit['usage']);
}

/** The windows in a successful quota body; null when it has no `data.limits` list. */
export function parseZaiQuota(body: unknown): { windows: PlanUsageWindow[] } | null {
  const limits = recordOf(recordOf(body)?.['data'])?.['limits'];
  if (!Array.isArray(limits)) return null;
  const windows: PlanUsageWindow[] = [];
  for (const entry of limits) {
    const limit = recordOf(entry);
    if (!limit) continue;
    const percent = percentFor(limit);
    if (percent === null) continue;
    const resetsAt = isoFromEpochOrIso(limit['nextResetTime']);
    let window: PlanUsageWindow;
    if (limit['type'] === 'TIME_LIMIT') {
      window = windowFromDuration('monthly', 'MCP calls', 'MCP', percent, resetsAt, 43200);
    } else if (limit['type'] === 'TOKENS_LIMIT') {
      const minutes = minutesOf(numberOf(limit['unit']), numberOf(limit['number']));
      window = minutes === null
        ? windowFromDuration('pool:tokens', 'Tokens', 'Tok', percent, resetsAt, null)
        : durationWindow(minutes, percent, resetsAt);
    } else {
      continue;
    }
    if (!windows.some((existing) => existing.id === window.id)) windows.push(window);
  }
  return { windows };
}

async function collectZai(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const stored = await ctx.readCredential('zai');
  const key = stored ?? configApiKey('zai');
  if (key === null) return [notConfigured('zai', 'z.ai')];
  const base: AccountBase = { key: 'zai:key', label: 'GLM Coding Plan key', plan: PLAN, source: 'api' };
  try {
    const reply = await fetchJson(ctx, zaiQuotaUrl(ctx.config.zaiSite), {
      Authorization: key,
      'Accept-Language': 'en-US,en',
    });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(base, reply, { providerName: 'z.ai', rejected: 'z.ai key rejected' })];
    }
    const body = recordOf(reply.body);
    if (body?.['success'] === false) {
      return [numberOf(body['code']) === 500
        ? unavailableAccount(base, 'No GLM Coding Plan on this key')
        : errorAccount(base, 'unreadable usage response')];
    }
    const reading = parseZaiQuota(reply.body);
    return [reading ? okAccount(base, reading) : errorAccount(base, 'unreadable usage response')];
  } catch (err) {
    return [thrownFailure(base, err)];
  }
}

export const zaiCollector: PlanUsageCollector = {
  id: 'zai',
  collect: collectZai,
};
