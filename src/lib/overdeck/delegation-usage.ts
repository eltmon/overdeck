/**
 * What one delegated worker used, summed from `cost_events` when somebody reads it (PAN-8211).
 * Usage often arrives after the report, so the delegation log never stores an amount.
 *
 * The rules are those of the gateway usage and the review routes: one call without a price makes the
 * whole amount unknown, and no recorded call is unknown too, never 0.
 */
import type { DelegationUsage } from '@overdeck/contracts';

import { type AIProvider, getPricing, LONG_CONTEXT_ABOVE } from '../cost.js';
import { cacheWriteCost, currentReadPricing, effectivePricing, pricingModelId } from '../costs/read-pricing.js';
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
  /** Calls that say themselves that their price is unknown. */
  unpriced: number;
  /** Calls with tokens and an amount of 0, and no word about where that comes from. */
  zero: number;
  reported: number;
  /** Input tokens of the largest call. */
  largest: number;
}

function providerOf(model: string): AIProvider | null {
  try {
    const { name } = getProviderForModel(model);
    return name === 'anthropic' || name === 'openai' || name === 'google' ? name : 'custom';
  } catch {
    return null;
  }
}

/** A harness-namespaced id (`kimi-code/k3`) has its price under the bare id. The same name at a user's own gateway may cost anything. */
const pricedIds = (model: string): string[] => (model.startsWith('custom:') ? [model] : [model, model.slice(model.indexOf('/') + 1)]);

/** Whether the price table says that the model costs nothing. */
function isFree(model: string | null): boolean {
  const provider = model === null ? null : providerOf(model);
  if (model === null || provider === null) return false;
  const price = pricedIds(model).map((id) => getPricing(provider, pricingModelId(id))).find((found) => found !== null);
  return price?.inputPer1k === 0 && price.outputPer1k === 0;
}

/**
 * The same tokens at the prices of `model`. An estimate: another model would have used other tokens.
 * Null for a model without a price, when it has no price for a kind of token that was used, and when a call was
 * so long that the model has other prices for it.
 */
function priceOn(model: string, tokens: Omit<UsageRow, 'calls' | 'cost' | 'unpriced' | 'zero' | 'reported'>): number | null {
  const provider = providerOf(model);
  if (provider === null) return null;
  const prices = currentReadPricing();
  const priced = pricedIds(model).map((id) => ({ id: pricingModelId(id), ...effectivePricing({ provider, model: id }, prices) })).find(({ rates }) => rates !== null);
  if (!priced?.rates) return null;
  const { id, rates, source } = priced;
  // The price table says 0 for a cache rate it does not know. The user's own 0 is a price.
  const own = prices.overrides[id];
  if (rates.input > 0 && ((tokens.cacheRead > 0 && rates.cacheRead === 0 && own?.cacheRead !== 0) || (tokens.cacheWrite > 0 && rates.cacheWrite === 0 && own?.cacheWrite !== 0))) return null;
  if (source === 'recorded' && tokens.largest > (LONG_CONTEXT_ABOVE[getPricing(provider, id)?.model ?? ''] ?? Infinity)) return null;
  return (tokens.input * rates.input + tokens.output * rates.output + tokens.cacheRead * rates.cacheRead + cacheWriteCost(tokens, rates)) / 1e6;
}

const CALLS = 'FROM cost_events WHERE agent_id = ? AND ts >= ? AND ts < ?';
const ZERO = '(cost_basis IS NULL AND cost = 0 AND COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0) > 0)';

/** The calls of the agent `agentId` from `fromMs` until `beforeMs` (null: until now), compared with `callerModel`. */
export function delegationUsageOf(agentId: string, fromMs: number, beforeMs: number | null, callerModel: string | null): DelegationUsage {
  const db = getOverdeckDatabase();
  const calls = [agentId, fromMs, beforeMs ?? Number.MAX_SAFE_INTEGER] as const;
  const row = db.prepare(`
    SELECT COUNT(*) AS calls,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
      COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite, COALESCE(SUM(cache_write_1h), 0) AS cacheWrite1h,
      COALESCE(SUM(cost), 0) AS cost,
      COALESCE(SUM(cost_basis IS 'unknown' OR cost IS NULL), 0) AS unpriced,
      COALESCE(SUM(${ZERO}), 0) AS zero,
      COALESCE(SUM(cost_basis IS 'reported'), 0) AS reported,
      COALESCE(MAX(COALESCE(input, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)), 0) AS largest
    ${CALLS}
  `).get<UsageRow>(...calls)!;
  if (row.calls === 0) return UNKNOWN_USAGE;
  const { input, output, cacheRead, cacheWrite } = row;
  const tokens = input + output + cacheRead + cacheWrite > 0 ? { input, output, cacheRead, cacheWrite } : null;
  const callerModelUsd = tokens === null || callerModel === null ? null : priceOn(callerModel, row);
  const unpriced = row.unpriced > 0
    || (row.zero > 0 && db.prepare(`SELECT DISTINCT model ${CALLS} AND ${ZERO}`).all<{ model: string | null }>(...calls).some(({ model }) => !isFree(model)));
  if (unpriced) return { tokens, costUsd: null, basis: 'unknown', callerModelUsd };
  return { tokens, costUsd: row.cost, basis: row.reported === row.calls ? 'reported' : 'estimated', callerModelUsd };
}
