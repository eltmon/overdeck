/**
 * What one delegated worker used, summed from `cost_events` when somebody reads it (PAN-8211).
 * Usage often arrives after the report, so the delegation log never stores an amount.
 *
 * The rules are those of the gateway usage and the review routes: one call without a price makes the
 * whole amount unknown, and no recorded call is unknown too, never 0.
 */
import type { DelegationUsage } from '@overdeck/contracts';

import type { AIProvider } from '../cost.js';
import { cacheWriteCost, currentReadPricing, effectivePricing } from '../costs/read-pricing.js';
import { getProviderForModel } from '../providers.js';
import { getOverdeckDatabase } from './infra.js';

export const UNKNOWN_USAGE: DelegationUsage = { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null };

interface UsageRow {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cost: number;
  unpriced: number;
  reported: number;
}

/**
 * The same tokens at the prices of `model`. An estimate: another model would have used other tokens.
 * Null for a model without a price, and when it has no price for a kind of token that was used.
 */
function priceOn(model: string, tokens: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h'>): number | null {
  let provider: AIProvider;
  try {
    const { name } = getProviderForModel(model);
    provider = name === 'anthropic' || name === 'openai' || name === 'google' ? name : 'custom';
  } catch {
    return null;
  }
  // A harness-namespaced id (`kimi-code/k3`) has its price under the bare id.
  const prices = currentReadPricing();
  const rates = [model, model.slice(model.indexOf('/') + 1)].map((id) => effectivePricing({ provider, model: id }, prices).rates).find((found) => found !== null);
  if (!rates) return null;
  // The price table says 0 for a cache rate it does not know.
  if (rates.input > 0 && ((tokens.cacheRead > 0 && rates.cacheRead === 0) || (tokens.cacheWrite > 0 && rates.cacheWrite === 0))) return null;
  return (tokens.input * rates.input + tokens.output * rates.output + tokens.cacheRead * rates.cacheRead + cacheWriteCost(tokens, rates)) / 1e6;
}

/** The calls of the agent `agentId` from `fromMs` until `beforeMs` (null: until now), compared with `callerModel`. */
export function delegationUsageOf(agentId: string, fromMs: number, beforeMs: number | null, callerModel: string | null): DelegationUsage {
  const row = getOverdeckDatabase().prepare(`
    SELECT COUNT(*) AS calls,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
      COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite, COALESCE(SUM(cache_write_1h), 0) AS cacheWrite1h,
      COALESCE(SUM(cost), 0) AS cost,
      COALESCE(SUM(cost_basis IS 'unknown' OR cost IS NULL OR (cost_basis IS NULL AND cost = 0
        AND COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0) > 0)), 0) AS unpriced,
      COALESCE(SUM(cost_basis IS 'reported'), 0) AS reported
    FROM cost_events WHERE agent_id = ? AND ts >= ? AND ts < ?
  `).get<UsageRow>(agentId, fromMs, beforeMs ?? Number.MAX_SAFE_INTEGER)!;
  if (row.calls === 0) return UNKNOWN_USAGE;
  const { input, output, cacheRead, cacheWrite } = row;
  const tokens = input + output + cacheRead + cacheWrite > 0 ? { input, output, cacheRead, cacheWrite } : null;
  const callerModelUsd = tokens === null || callerModel === null ? null : priceOn(callerModel, row);
  if (row.unpriced > 0) return { tokens, costUsd: null, basis: 'unknown', callerModelUsd };
  return { tokens, costUsd: row.cost, basis: row.reported === row.calls ? 'reported' : 'estimated', callerModelUsd };
}
