/**
 * Read-time pricing (PAN-6056 FR-6): the one function that decides a cost
 * event's effective cost and where that number came from.
 *
 * Recorded events are never rewritten (NFR-3). Readers (the summary route, the
 * fleet self row, the usage rollups) call `effectiveCost` per event or per
 * aggregated row. Rules, first match wins, on the model id with its
 * `oai@|cx@|go@` routing prefix stripped:
 *   1. `usage.model_prices.<id>.map_to` ⇒ the row's own rates where given, else
 *      the mapped model's price-table rates (its provider, then any provider),
 *      else its LiteLLM rates. No rates ⇒ fall through to rule 3. `mapped`.
 *   2. `usage.model_prices.<id>` has input or output ⇒ those rates. `override`.
 *   3. Stored cost > 0 ⇒ stored cost. `recorded`.
 *   4. A price-table row exists ⇒ stored cost (a genuinely free model). `recorded`.
 *   5. LiteLLM has the model ⇒ computed. `inferred`.
 *   6. Otherwise 0. `unpriced`.
 *
 * Computed cost is linear in tokens and is not rounded here, so pricing an
 * aggregated row equals summing its events; callers round the totals they show.
 * Long-context multipliers are not applied to override, mapped or inferred rates.
 */
import { getPricing, type AIProvider, type ModelPricing } from '../cost.js';
import { readPlanUsageConfig, type ModelPriceOverride } from '../plan-usage/config.js';
import { lookupLiteLlmPrice, type LiteLlmRates } from './litellm-prices.js';

export type PricingSource = 'recorded' | 'override' | 'mapped' | 'inferred' | 'unpriced';

/** USD per 1M tokens, every rate resolved. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  /** A 5-minute cache write, and one of unknown duration. */
  cacheWrite: number;
  cacheWrite1h: number;
}

export interface ReadPricing {
  overrides: Readonly<Record<string, ModelPriceOverride>>;
  litellm: (model: string) => LiteLlmRates | null;
}

export interface PricedEventLike {
  provider?: string | null;
  model?: string | null;
  cost?: number | null;
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  /** The part of `cacheWrite` written for 1 hour. */
  cacheWrite1h?: number | null;
}

export interface EffectivePricing {
  cost: number;
  source: PricingSource;
  /** The rates behind `cost`; null when they are unknown (a recorded cost with no price row, or unpriced). */
  rates: Rates | null;
}

const PROVIDERS: readonly AIProvider[] = ['anthropic', 'openai', 'google', 'custom'];
const ROUTING_PREFIX = /^(?:oai|cx|go)@/;

export function currentReadPricing(): ReadPricing {
  return { overrides: readPlanUsageConfig().modelPrices, litellm: lookupLiteLlmPrice };
}

/** The model id readers price: the routing prefix stripped. */
export function pricingModelId(model: string | null | undefined): string {
  return (model ?? '').replace(ROUTING_PREFIX, '');
}

function isProvider(value: string | null | undefined): value is AIProvider {
  return value !== null && value !== undefined && (PROVIDERS as readonly string[]).includes(value);
}

function tablePricing(provider: string | null | undefined, model: string, anyProvider: boolean): ModelPricing | null {
  if (isProvider(provider)) {
    const own = getPricing(provider, model);
    if (own) return own;
  }
  if (!anyProvider) return null;
  for (const candidate of PROVIDERS) {
    const found = getPricing(candidate, model);
    if (found) return found;
  }
  return null;
}

/** Price-table rates per 1M; missing cache rates cost 0, as in `calculateCost`. */
function ratesFromTable(pricing: ModelPricing): Rates {
  return {
    input: pricing.inputPer1k * 1000,
    output: pricing.outputPer1k * 1000,
    cacheRead: (pricing.cacheReadPer1k ?? 0) * 1000,
    cacheWrite: (pricing.cacheWrite5mPer1k ?? 0) * 1000,
    cacheWrite1h: (pricing.cacheWrite1hPer1k ?? pricing.cacheWrite5mPer1k ?? 0) * 1000,
  };
}

/** LiteLLM rates per 1M; a missing cache rate uses the input rate. */
function ratesFromLiteLlm(rates: LiteLlmRates): Rates {
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead ?? rates.input,
    cacheWrite: rates.cacheWrite ?? rates.input,
    cacheWrite1h: rates.cacheWrite ?? rates.input,
  };
}

function overlay(base: Rates, row: ModelPriceOverride): Rates {
  return {
    input: row.input ?? base.input,
    output: row.output ?? base.output,
    cacheRead: row.cacheRead ?? base.cacheRead,
    cacheWrite: row.cacheWrite ?? base.cacheWrite,
    cacheWrite1h: row.cacheWrite ?? base.cacheWrite1h,
  };
}

/** Both parts of the cache writes at their own rates, in USD × 1M. */
export function cacheWriteCost(event: Pick<PricedEventLike, 'cacheWrite' | 'cacheWrite1h'>, rates: Rates): number {
  const written1h = event.cacheWrite1h ?? 0;
  return ((event.cacheWrite ?? 0) - written1h) * rates.cacheWrite + written1h * rates.cacheWrite1h;
}

function computeCost(event: PricedEventLike, rates: Rates): number {
  return (
    (event.input ?? 0) * rates.input
    + (event.output ?? 0) * rates.output
    + (event.cacheRead ?? 0) * rates.cacheRead
    + cacheWriteCost(event, rates)
  ) / 1e6;
}

/** The rates of a price the user set; its `cache_write` is used for both durations. */
function ownRates(row: ModelPriceOverride): Rates {
  const input = row.input ?? 0;
  const cacheWrite = row.cacheWrite ?? input;
  return { input, output: row.output ?? 0, cacheRead: row.cacheRead ?? input, cacheWrite, cacheWrite1h: cacheWrite };
}

function mappedRates(provider: string | null | undefined, row: ModelPriceOverride, p: ReadPricing): Rates | null {
  const target = row.mapTo!;
  const table = tablePricing(provider, target, true);
  const litellm = table ? null : p.litellm(target);
  const base = table ? ratesFromTable(table) : litellm ? ratesFromLiteLlm(litellm) : null;
  if (base) return overlay(base, row);
  // The mapped model is unknown; the row's own input/output alone still price it.
  if (row.input !== undefined || row.output !== undefined) {
    return ownRates(row);
  }
  return null;
}

export function effectivePricing(event: PricedEventLike, p: ReadPricing): EffectivePricing {
  const id = pricingModelId(event.model);
  const row = id ? p.overrides[id] : undefined;
  const stored = typeof event.cost === 'number' && Number.isFinite(event.cost) ? event.cost : 0;

  if (row?.mapTo) {
    const rates = mappedRates(event.provider, row, p);
    if (rates) return { cost: computeCost(event, rates), source: 'mapped', rates };
  } else if (row && (row.input !== undefined || row.output !== undefined)) {
    const rates = ownRates(row);
    return { cost: computeCost(event, rates), source: 'override', rates };
  }

  const table = id ? tablePricing(event.provider, id, false) : null;
  if (stored > 0) return { cost: stored, source: 'recorded', rates: table ? ratesFromTable(table) : null };
  if (table) return { cost: stored, source: 'recorded', rates: ratesFromTable(table) };

  const litellm = id ? p.litellm(id) : null;
  if (litellm) {
    const rates = ratesFromLiteLlm(litellm);
    return { cost: computeCost(event, rates), source: 'inferred', rates };
  }
  return { cost: 0, source: 'unpriced', rates: null };
}

export function effectiveCost(event: PricedEventLike, p: ReadPricing): { cost: number; source: PricingSource } {
  const { cost, source } = effectivePricing(event, p);
  return { cost, source };
}
