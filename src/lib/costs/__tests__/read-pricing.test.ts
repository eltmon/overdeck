import { describe, expect, it } from 'vitest';

import type { ModelPriceOverride } from '../../plan-usage/config.js';
import type { LiteLlmRates } from '../litellm-prices.js';
import { effectiveCost, effectivePricing, pricingModelId, type ReadPricing } from '../read-pricing.js';

function pricing(overrides: Record<string, ModelPriceOverride> = {}, litellm: Record<string, LiteLlmRates> = {}): ReadPricing {
  return { overrides, litellm: (model) => litellm[model] ?? null };
}

const TOKENS = { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 10_000 };

describe('effectiveCost', () => {
  it('rule 1: map_to prices the model at the mapped model price-table rates', () => {
    const result = effectivePricing(
      { provider: 'custom', model: 'x', cost: 0, ...TOKENS },
      pricing({ x: { mapTo: 'claude-sonnet-4-5' } }),
    );
    // claude-sonnet-4 row: $3 in, $15 out, $0.30 cache read, $3.75 cache write per 1M.
    expect(result.source).toBe('mapped');
    expect(result.rates).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 });
    expect(result.cost).toBeCloseTo(3 + 1.5 + 0.6 + 0.0375, 10);
  });

  it('rule 1: the override row own rates win over the mapped model rates', () => {
    const { cost, source } = effectiveCost(
      { provider: 'custom', model: 'x', cost: 9, input: 1_000_000, output: 0 },
      pricing({ x: { mapTo: 'claude-sonnet-4-5', input: 1 } }),
    );
    expect(source).toBe('mapped');
    expect(cost).toBeCloseTo(1, 10);
  });

  it('rule 1: an unknown mapped model falls back to LiteLLM, then falls through', () => {
    expect(effectiveCost({ model: 'x', cost: 0, input: 1_000_000 }, pricing({ x: { mapTo: 'lite-only' } }, { 'lite-only': { input: 4, output: 8 } })))
      .toEqual({ cost: 4, source: 'mapped' });
    expect(effectiveCost({ model: 'x', cost: 0.25, input: 1_000_000 }, pricing({ x: { mapTo: 'nowhere' } })))
      .toEqual({ cost: 0.25, source: 'recorded' });
  });

  it('rule 2: an override prices blank cache rates at the input rate', () => {
    const { cost, source } = effectiveCost(
      { provider: 'anthropic', model: 'claude-sonnet-4-6', cost: 0.5, input: 0, output: 0, cacheRead: 1_000_000 },
      pricing({ 'claude-sonnet-4-6': { input: 1, output: 2 } }),
    );
    expect(source).toBe('override');
    expect(cost).toBeCloseTo(1, 10);
  });

  it('rule 3: a stored cost above 0 is recorded', () => {
    expect(effectiveCost({ provider: 'custom', model: 'anything', cost: 0.5, ...TOKENS }, pricing()))
      .toEqual({ cost: 0.5, source: 'recorded' });
  });

  it('rule 4: a free model with a price-table row stays at its stored 0', () => {
    expect(effectiveCost({ provider: 'custom', model: 'jev-1.13-free', cost: 0, ...TOKENS }, pricing({}, { 'jev-1.13-free': { input: 5, output: 5 } })))
      .toEqual({ cost: 0, source: 'recorded' });
  });

  it('rule 5: an unknown model with a LiteLLM row is inferred; missing cache rates use the input rate', () => {
    const result = effectivePricing(
      { provider: 'custom', model: 'future-model', cost: 0, input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 },
      pricing({}, { 'future-model': { input: 2, output: 6 } }),
    );
    expect(result.source).toBe('inferred');
    expect(result.cost).toBeCloseTo(2 + 6 + 2, 10);
  });

  it('rule 6: an unknown model without a LiteLLM row is unpriced', () => {
    expect(effectiveCost({ provider: 'custom', model: 'future-model', cost: 0, ...TOKENS }, pricing()))
      .toEqual({ cost: 0, source: 'unpriced' });
  });

  it('strips the oai@/cx@/go@ routing prefix before matching', () => {
    expect(pricingModelId('oai@gpt-5.5')).toBe('gpt-5.5');
    expect(effectiveCost({ model: 'cx@x', cost: 0, input: 1_000_000 }, pricing({ x: { input: 7, output: 0 } })))
      .toEqual({ cost: 7, source: 'override' });
  });

  it('does not round, so pricing an aggregate equals summing its parts', () => {
    const p = pricing({ m: { input: 0.3, output: 0.7 } });
    const parts = [{ input: 1, output: 3 }, { input: 7, output: 11 }, { input: 13, output: 2 }];
    const sum = parts.reduce((total, part) => total + effectiveCost({ model: 'm', ...part }, p).cost, 0);
    const aggregate = effectiveCost({ model: 'm', input: 21, output: 16 }, p).cost;
    expect(aggregate).toBeCloseTo(sum, 15);
    expect(aggregate).toBe((21 * 0.3 + 16 * 0.7) / 1e6);
  });
});

describe('1-hour cache writes (PAN-7459)', () => {
  const event = { provider: 'custom', model: 'x', cost: 0, cacheWrite: 1_000_000, cacheWrite1h: 600_000 };

  it('prices them at the 1-hour rate of the mapped model', () => {
    expect(effectiveCost(event, pricing({ x: { mapTo: 'claude-sonnet-4-5' } })).cost).toBeCloseTo(0.4 * 3.75 + 0.6 * 6, 10);
  });

  it('uses a cache_write the user set, and a LiteLLM rate, for both durations', () => {
    expect(effectiveCost(event, pricing({ x: { mapTo: 'claude-sonnet-4-5', cacheWrite: 2 } })).cost).toBeCloseTo(2, 10);
    expect(effectiveCost(event, pricing({ x: { input: 1, output: 1, cacheWrite: 5 } })).cost).toBeCloseTo(5, 10);
    expect(effectiveCost(event, pricing({}, { x: { input: 1, output: 1, cacheWrite: 4 } })).cost).toBeCloseTo(4, 10);
  });
});
