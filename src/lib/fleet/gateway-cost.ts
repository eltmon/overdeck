/**
 * What a call through a custom gateway cost (PAN-8204), from the usage that a
 * pi or omp transcript holds for it.
 *
 * The harness registry has no prices for these models (`gateway-launch.ts`), so
 * the harness writes a total of 0 for every call. That 0 says nothing. An amount
 * counts as reported only when the harness marks it as the provider's own, or
 * when it is not 0, because the harness cannot compute one itself.
 */
import type { CostBasis } from '@overdeck/contracts';

import { loadConfigSync } from '../config-yaml.js';
import { type GatewayConfig, NO_GATEWAYS } from '../config-yaml/gateways.js';
import { gatewayModelId, gatewayOfProviderId } from './gateway-model-id.js';

export interface GatewayCallUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** `usage.cost` of the transcript. */
  cost?: { total?: number; totalFromProvider?: boolean };
  /** The call ended in an error. */
  failed?: boolean;
}

export interface GatewayCharge {
  /** With the gateway's prefix, as in the settings and the Agents Directory. */
  model: string;
  /** 0 when `basis` is `unknown`. */
  cost: number;
  basis: CostBasis;
}

function configuredGateways(): ReadonlyMap<string, GatewayConfig> {
  return (loadConfigSync().config.customGateways ?? NO_GATEWAYS).gateways;
}

function priceOf(tokens: number, pricePer1M: number | undefined): number | undefined {
  if (tokens === 0) return 0;
  return pricePer1M === undefined ? undefined : (tokens / 1_000_000) * pricePer1M;
}

/**
 * The charge of one call, or null when `provider` is no custom gateway.
 * `skip` marks a failed call without any usage: it used nothing that anybody
 * reported, and one refused request must not hide the cost of the whole run.
 */
export function gatewayCharge(
  provider: string | null | undefined,
  modelId: string,
  usage: GatewayCallUsage,
  gateways: () => ReadonlyMap<string, GatewayConfig> = configuredGateways,
): GatewayCharge | 'skip' | null {
  const name = provider ? gatewayOfProviderId(provider) : null;
  if (!name) return null;
  const model = gatewayModelId(name, modelId);
  const total = usage.cost?.total;
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0 && (usage.cost?.totalFromProvider === true || total > 0)) {
    return { model, cost: total, basis: 'reported' };
  }
  // No price for cached tokens can be configured, so they count as input.
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  if (input + usage.output === 0) return usage.failed ? 'skip' : { model, cost: 0, basis: 'unknown' };
  const prices = gateways().get(name)?.models.find((listed) => listed.id === modelId);
  const inputCost = priceOf(input, prices?.inputPricePer1M);
  const outputCost = priceOf(usage.output, prices?.outputPricePer1M);
  if (inputCost === undefined || outputCost === undefined) return { model, cost: 0, basis: 'unknown' };
  return { model, cost: inputCost + outputCost, basis: 'estimated' };
}
