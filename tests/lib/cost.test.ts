/**
 * Tests for cost.ts - Cost Tracking System
 */

import { describe, it, expect } from 'vitest';
import {
  calculateCost,
  getPricing,
  summarizeCosts,
  DEFAULT_PRICING,
  type TokenUsage,
  type CostEntry,
  type ModelPricing,
} from '../../src/lib/cost.js';
import { normalizeModelName } from '../../src/lib/cost-parsers/jsonl-parser.js';

describe('cost module', () => {
  describe('DEFAULT_PRICING - Pricing Accuracy', () => {
    it('should have correct pricing for claude-opus-5-5', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-opus-5-5');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.004);
      expect(pricing?.outputPer1k).toBe(0.020);
      expect(pricing?.cacheReadPer1k).toBe(0.0002);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.005);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.008);
    });

    it('should have correct pricing for claude-opus-5-6', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-opus-5-6');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.004);
      expect(pricing?.outputPer1k).toBe(0.020);
      expect(pricing?.cacheReadPer1k).toBe(0.0002);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.005);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.008);
    });

    it('should have correct pricing for claude-sonnet-5-6', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-sonnet-5-6');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.002);
      expect(pricing?.outputPer1k).toBe(0.010);
      expect(pricing?.cacheReadPer1k).toBe(0.0001);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.0025);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.004);
    });

    it('prices Opus 5.6 and Sonnet 5.6 identically to their 5.5 predecessors (PAN-7017)', () => {
      const usage: TokenUsage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };

      const opus56Cost = calculateCost(usage, getPricing('anthropic', 'claude-opus-5-6')!);
      const opus55Cost = calculateCost(usage, getPricing('anthropic', 'claude-opus-5-5')!);
      expect(opus56Cost).toBe(opus55Cost);
      expect(opus56Cost).toBeCloseTo(24);

      const sonnet56Cost = calculateCost(usage, getPricing('anthropic', 'claude-sonnet-5-6')!);
      const sonnet55Cost = calculateCost(usage, getPricing('anthropic', 'claude-sonnet-5-5')!);
      expect(sonnet56Cost).toBe(sonnet55Cost);
      expect(sonnet56Cost).toBeCloseTo(12);

      expect(getPricing('anthropic', 'claude-opus-5-6-20261221')?.model).toBe('claude-opus-5-6');
      expect(getPricing('anthropic', 'claude-sonnet-5-6-20261221')?.model).toBe('claude-sonnet-5-6');
    });

    it('should have correct pricing for claude-opus-4-6', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-opus-4-6');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.005);
      expect(pricing?.outputPer1k).toBe(0.025);
      expect(pricing?.cacheReadPer1k).toBe(0.0005);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.00625);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.01);
    });

    it('should have correct pricing for claude-sonnet-4-6', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-sonnet-4-6');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.003);
      expect(pricing?.outputPer1k).toBe(0.015);
      expect(pricing?.cacheReadPer1k).toBe(0.0003);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.00375);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.006);
    });

    it('should have correct introductory pricing for claude-sonnet-5', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-sonnet-5');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.002);
      expect(pricing?.outputPer1k).toBe(0.010);
      expect(pricing?.cacheReadPer1k).toBe(0.0002);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.0025);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.004);
    });

    it('should price claude-sonnet-5-5 distinctly from claude-sonnet-5, with the 2026-10-07 cache-read cut', () => {
      const pricing = getPricing('anthropic', 'claude-sonnet-5-5');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-sonnet-5-5');
      expect(pricing?.inputPer1k).toBe(0.002);
      expect(pricing?.outputPer1k).toBe(0.010);
      expect(pricing?.cacheReadPer1k).toBe(0.0001);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.0025);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.004);

      const cost = calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing!);
      expect(cost).toBe(12);

      const cacheCost = calculateCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, pricing!);
      expect(cacheCost).toBe(0.1);
    });

    it('should price claude-fable-5-2 at its 2026-11-09 launch rates, distinct from claude-fable-5-1', () => {
      const pricing = getPricing('anthropic', 'claude-fable-5-2');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-fable-5-2');

      const cost = calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing!);
      expect(cost).toBeCloseTo(48, 6);

      const cacheReadCost = calculateCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, pricing!);
      expect(cacheReadCost).toBeCloseTo(0.2, 6);

      const cacheWrite5mCost = calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheTTL: '5m' }, pricing!);
      expect(cacheWrite5mCost).toBeCloseTo(10, 6);

      const cacheWrite1hCost = calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheTTL: '1h' }, pricing!);
      expect(cacheWrite1hCost).toBeCloseTo(16, 6);

      expect(getPricing('anthropic', 'claude-fable-5-1')?.model).toBe('claude-fable-5-1');
    });

    it('should price claude-haiku-5-5 at its prompts-up-to-100K rates', () => {
      const pricing = getPricing('anthropic', 'claude-haiku-5-5');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-haiku-5-5');
      expect(pricing?.inputPer1k).toBe(0.0001);
      expect(pricing?.outputPer1k).toBe(0.0005);
      expect(pricing?.cacheReadPer1k).toBe(0.00001);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.000125);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.0002);
      expect(getPricing('anthropic', 'claude-haiku-4-5')?.model).toBe('claude-haiku-4-5');
    });

    it('should have correct pricing for claude-haiku-4-5', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-haiku-4-5');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.001);
      expect(pricing?.outputPer1k).toBe(0.005);
      expect(pricing?.cacheReadPer1k).toBe(0.0001);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.00125);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.002);
    });

    it('should have correct pricing for claude-opus-4-1', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-opus-4-1');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.015);
      expect(pricing?.outputPer1k).toBe(0.075);
      expect(pricing?.cacheReadPer1k).toBe(0.0015);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.01875);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.03);
    });

    it('should have correct pricing for claude-opus-4', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-opus-4');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.015);
      expect(pricing?.outputPer1k).toBe(0.075);
      expect(pricing?.cacheReadPer1k).toBe(0.0015); // Fixed from 0.00175
      expect(pricing?.cacheWrite5mPer1k).toBe(0.01875);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.03);
    });

    it('should have correct pricing for claude-sonnet-4', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-sonnet-4');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.003);
      expect(pricing?.outputPer1k).toBe(0.015);
      expect(pricing?.cacheReadPer1k).toBe(0.0003);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.00375);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.006);
    });

    it('should have correct pricing for claude-haiku-3 (legacy)', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-haiku-3');
      expect(pricing).toBeDefined();
      expect(pricing?.inputPer1k).toBe(0.00025);
      expect(pricing?.outputPer1k).toBe(0.00125);
      expect(pricing?.cacheReadPer1k).toBe(0.00003);
      expect(pricing?.cacheWrite5mPer1k).toBe(0.0003);
      expect(pricing?.cacheWrite1hPer1k).toBe(0.0005);
    });

    it('should NOT have claude-haiku-3.5 (removed)', () => {
      const pricing = DEFAULT_PRICING.find(p => p.model === 'claude-haiku-3.5');
      expect(pricing).toBeUndefined();
    });

    it('should have dual cache TTL pricing for all Anthropic models', () => {
      const anthropicModels = DEFAULT_PRICING.filter(p => p.provider === 'anthropic');
      anthropicModels.forEach(model => {
        expect(model.cacheWrite5mPer1k).toBeDefined();
        expect(model.cacheWrite1hPer1k).toBeDefined();
        // Verify 1h is 2x input, 5m is 1.25x input (within rounding tolerance)
        expect(model.cacheWrite1hPer1k).toBeCloseTo(model.inputPer1k * 2, 4);
        expect(model.cacheWrite5mPer1k!).toBeCloseTo(model.inputPer1k * 1.25, 4);
      });
    });
  });

  describe('getPricing', () => {
    it('should get pricing by exact match', () => {
      const pricing = getPricing('anthropic', 'claude-sonnet-4');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-sonnet-4');
    });

    it('should get pricing by partial match with date suffix', () => {
      const pricing = getPricing('anthropic', 'claude-sonnet-4-20250101');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-sonnet-4');
    });

    it('should get pricing for 4-6 models with date suffix', () => {
      const pricing = getPricing('anthropic', 'claude-opus-4-6-20250929');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-opus-4-6');
    });

    it('should fallback claude-haiku-3.5 to claude-haiku-3 via partial match', () => {
      // haiku-3.5 was removed, but getPricing does partial matching,
      // so "claude-haiku-3.5" matches "claude-haiku-3" (legacy fallback)
      const pricing = getPricing('anthropic', 'claude-haiku-3.5');
      expect(pricing).toBeDefined();
      expect(pricing?.model).toBe('claude-haiku-3');
    });

    it('should return null for unknown model', () => {
      const pricing = getPricing('anthropic', 'claude-unknown-model');
      expect(pricing).toBeNull();
    });

    it('prices gemini-4-argon at $4/$20/$0.20 from 2026-12-01 (PAN-6079)', () => {
      const argon = getPricing('google', 'gemini-4-argon');
      expect(argon?.model).toBe('gemini-4-argon');
      expect(argon?.inputPer1k).toBe(0.004);
      expect(argon?.outputPer1k).toBe(0.020);
      expect(argon?.cacheReadPer1k).toBe(0.0002);
    });

    it.each([
      ['gemini-4-carbon', 24, 0.2],
      ['gemini-4-neon', 18, 0.15],
      ['gemini-4-hydrogen', 9, 0.075],
    ] as const)('prices %s at its current rates (PAN-5586, PAN-6079)', (id, total, cached) => {
      const pricing = getPricing('google', id);
      expect(pricing?.model).toBe(id);
      expect(calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing!)).toBeCloseTo(total, 6);
      expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, pricing!)).toBeCloseTo(cached, 6);
    });

    it('prices gpt-6.1-sol distinctly from gpt-6-sol', () => {
      const sol61 = getPricing('openai', 'gpt-6.1-sol');
      const sol6 = getPricing('openai', 'gpt-6-sol');
      expect(sol61?.model).toBe('gpt-6.1-sol');
      expect(sol61?.cacheReadPer1k).toBe(0.0001);
      expect(sol6?.cacheReadPer1k).toBe(0.0002);
    });

    it('prices gpt-6.2-astra and gpt-6.2-sol from the 2026-11-18 pricing page (PAN-5522)', () => {
      const astra62 = getPricing('openai', 'gpt-6.2-astra');
      const astra6 = getPricing('openai', 'gpt-6-astra');
      expect(astra62?.model).toBe('gpt-6.2-astra');
      expect(astra62?.inputPer1k).toBe(0.008);
      expect(astra62?.cacheReadPer1k).toBe(0.0004);
      expect(astra62?.outputPer1k).toBe(0.040);
      expect(astra6?.inputPer1k).toBe(0.010);
      const sol62 = getPricing('openai', 'gpt-6.2-sol');
      expect(sol62?.model).toBe('gpt-6.2-sol');
      expect(sol62?.inputPer1k).toBe(0.002);
      expect(sol62?.cacheReadPer1k).toBe(0.0001);
      expect(sol62?.outputPer1k).toBe(0.010);
    });

    it('prices gpt-6.3-astra at the gpt-6.2-astra rate (PAN-6432)', () => {
      const astra63 = getPricing('openai', 'gpt-6.3-astra');
      expect(astra63?.model).toBe('gpt-6.3-astra');
      expect(astra63?.inputPer1k).toBe(0.008);
      expect(astra63?.cacheReadPer1k).toBe(0.0004);
      expect(astra63?.outputPer1k).toBe(0.040);
    });

    it('prices gpt-6.1-terra distinctly from gpt-5.6-terra', () => {
      const terra61 = getPricing('openai', 'gpt-6.1-terra');
      const terra56 = getPricing('openai', 'gpt-5.6-terra');
      expect(terra61?.model).toBe('gpt-6.1-terra');
      expect(terra61?.inputPer1k).toBe(0.001);
      expect(terra61?.cacheReadPer1k).toBe(0.00005);
      expect(terra61?.outputPer1k).toBe(0.005);
      expect(terra56?.model).toBe('gpt-5.6-terra');
      expect(terra56?.inputPer1k).toBe(0.002);
      expect(terra56?.cacheReadPer1k).toBe(0.0002);
      expect(terra56?.outputPer1k).toBe(0.012);
    });

    it.each([
      ['gpt-5.6-sol', 0.005, 0.0005, 0.030],
      ['gpt-5.6-terra', 0.002, 0.0002, 0.012],
      ['gpt-5.6-luna', 0.0002, 0.00002, 0.0012],
      ['gpt-5.5', 0.005, 0.0005, 0.030],
      ['gpt-5.4-mini', 0.00075, 0.000075, 0.0045],
      ['gpt-5.2', 0.00175, 0.000175, 0.014],
    ] as const)('prices %s at the 2026-11 official OpenAI rate', (model, input, cached, output) => {
      const pricing = getPricing('openai', model);
      expect(pricing?.model).toBe(model);
      expect(pricing?.inputPer1k).toBe(input);
      expect(pricing?.cacheReadPer1k).toBe(cached);
      expect(pricing?.outputPer1k).toBe(output);
    });

    it('prices gpt-5.5-pro at $30/$180 with no cached rate', () => {
      const pricing = getPricing('openai', 'gpt-5.5-pro');
      expect(pricing?.model).toBe('gpt-5.5-pro');
      expect(pricing?.inputPer1k).toBe(0.030);
      expect(pricing?.outputPer1k).toBe(0.180);
      expect(pricing?.cacheReadPer1k).toBeUndefined();
    });

    it.each([
      ['gpt-6-rosalind', 0.015, 0.0015, 0.075],
      ['gpt-6-astra-law', 0.010, 0.001, 0.050],
    ] as const)('prices %s through its own exact row', (model, input, cached, output) => {
      const pricing = getPricing('openai', model);
      expect(pricing?.model).toBe(model);
      expect(pricing?.inputPer1k).toBe(input);
      expect(pricing?.cacheReadPer1k).toBe(cached);
      expect(pricing?.outputPer1k).toBe(output);
    });
  });

  describe('calculateCost - Standard Calculation', () => {
    const pricing: ModelPricing = {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      inputPer1k: 0.003,
      outputPer1k: 0.015,
      cacheReadPer1k: 0.0003,
      cacheWrite5mPer1k: 0.00375,
      cacheWrite1hPer1k: 0.006,
      currency: 'USD',
    };

    it('should calculate cost for basic input/output tokens', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
      };
      const cost = calculateCost(usage, pricing);
      // (10000/1000 * 0.003) + (5000/1000 * 0.015) = 0.03 + 0.075 = 0.105
      expect(cost).toBe(0.105);
    });

    it('should calculate cost with cache read tokens', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
        cacheReadTokens: 20000,
      };
      const cost = calculateCost(usage, pricing);
      // 0.03 + 0.075 + (20000/1000 * 0.0003) = 0.105 + 0.006 = 0.111
      expect(cost).toBe(0.111);
    });

    it('should calculate cost with 5-minute cache write tokens (default)', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
        cacheWriteTokens: 8000,
      };
      const cost = calculateCost(usage, pricing);
      // 0.105 + (8000/1000 * 0.00375) = 0.105 + 0.03 = 0.135
      expect(cost).toBe(0.135);
    });

    it('should calculate cost with explicit 5-minute cache TTL', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
        cacheWriteTokens: 8000,
        cacheTTL: '5m',
      };
      const cost = calculateCost(usage, pricing);
      expect(cost).toBe(0.135);
    });

    it('should calculate cost with 1-hour cache TTL', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
        cacheWriteTokens: 8000,
        cacheTTL: '1h',
      };
      const cost = calculateCost(usage, pricing);
      // 0.105 + (8000/1000 * 0.006) = 0.105 + 0.048 = 0.153
      expect(cost).toBe(0.153);
    });

    it('should calculate cost with all token types', () => {
      const usage: TokenUsage = {
        inputTokens: 10000,
        outputTokens: 5000,
        cacheReadTokens: 20000,
        cacheWriteTokens: 8000,
        cacheTTL: '1h',
      };
      const cost = calculateCost(usage, pricing);
      // 0.03 + 0.075 + 0.006 + 0.048 = 0.159
      expect(cost).toBe(0.159);
    });
  });

  describe('calculateCost - Long-Context Pricing', () => {
    const sonnet4Pricing: ModelPricing = {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      inputPer1k: 0.003,
      outputPer1k: 0.015,
      currency: 'USD',
    };

    const sonnet46Pricing: ModelPricing = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputPer1k: 0.003,
      outputPer1k: 0.015,
      currency: 'USD',
    };

    it('should NOT apply long-context pricing for <=200K tokens (sonnet-4)', () => {
      const usage: TokenUsage = {
        inputTokens: 200000,
        outputTokens: 10000,
      };
      const cost = calculateCost(usage, sonnet4Pricing);
      // (200000/1000 * 0.003) + (10000/1000 * 0.015) = 0.6 + 0.15 = 0.75
      expect(cost).toBe(0.75);
    });

    it('should apply long-context pricing for >200K tokens (sonnet-4)', () => {
      const usage: TokenUsage = {
        inputTokens: 250000,
        outputTokens: 10000,
      };
      const cost = calculateCost(usage, sonnet4Pricing);
      // (250000/1000 * 0.003 * 2) + (10000/1000 * 0.015 * 1.5)
      // = 1.5 + 0.225 = 1.725
      expect(cost).toBe(1.725);
    });

    it('should NOT apply long-context pricing for >200K tokens (sonnet-4.6)', () => {
      const usage: TokenUsage = {
        inputTokens: 250000,
        outputTokens: 10000,
      };
      const cost = calculateCost(usage, sonnet46Pricing);
      expect(cost).toBe(0.9);
    });

    it('should include cache tokens in 200K threshold calculation', () => {
      const usage: TokenUsage = {
        inputTokens: 150000,
        outputTokens: 10000,
        cacheReadTokens: 30000,
        cacheWriteTokens: 30000,
      };
      const cost = calculateCost(usage, {
        ...sonnet4Pricing,
        cacheReadPer1k: 0.0003,
        cacheWrite5mPer1k: 0.00375,
      });
      // Total input: 150000 + 30000 + 30000 = 210000 (>200K, triggers long-context)
      // Input: 150000/1000 * 0.003 * 2 = 0.9
      // Output: 10000/1000 * 0.015 * 1.5 = 0.225
      // Cache read: 30000/1000 * 0.0003 = 0.009
      // Cache write: 30000/1000 * 0.00375 = 0.1125
      // Total: 0.9 + 0.225 + 0.009 + 0.1125 = 1.2465
      expect(cost).toBe(1.2465);
    });

    it('should NOT apply long-context pricing to opus models', () => {
      const opusPricing: ModelPricing = {
        provider: 'anthropic',
        model: 'claude-opus-4',
        inputPer1k: 0.015,
        outputPer1k: 0.075,
        currency: 'USD',
      };
      const usage: TokenUsage = {
        inputTokens: 250000,
        outputTokens: 10000,
      };
      const cost = calculateCost(usage, opusPricing);
      // No multiplier: (250000/1000 * 0.015) + (10000/1000 * 0.075) = 3.75 + 0.75 = 4.5
      expect(cost).toBe(4.5);
    });

    it('should NOT apply long-context pricing to haiku models', () => {
      const haikuPricing: ModelPricing = {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        inputPer1k: 0.001,
        outputPer1k: 0.005,
        currency: 'USD',
      };
      const usage: TokenUsage = {
        inputTokens: 250000,
        outputTokens: 10000,
      };
      const cost = calculateCost(usage, haikuPricing);
      // No multiplier: (250000/1000 * 0.001) + (10000/1000 * 0.005) = 0.25 + 0.05 = 0.3
      expect(cost).toBe(0.3);
    });

    describe('claude-haiku-5-5 prompt-size tiers', () => {
      const haiku55 = () => getPricing('anthropic', 'claude-haiku-5-5')!;

      it('charges the <=100K rates at exactly 100K total input tokens', () => {
        const usage: TokenUsage = {
          inputTokens: 60_000,
          outputTokens: 20_000,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 10_000,
          cacheTTL: '1h',
        };
        // Total input 60K + 30K + 10K = 100K: not over the tier boundary.
        // 60 * 0.0001 + 20 * 0.0005 + 30 * 0.00001 + 10 * 0.0002
        // = 0.006 + 0.01 + 0.0003 + 0.002 = 0.0183
        expect(calculateCost(usage, haiku55())).toBeCloseTo(0.0183, 6);
      });

      it('charges 5x on input, output, cache reads and cache writes above 100K', () => {
        const usage: TokenUsage = {
          inputTokens: 60_001,
          outputTokens: 20_000,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 10_000,
          cacheTTL: '1h',
        };
        // Total input 100,001 tokens: every component at the >100K rate.
        // 60.001 * 0.0005 + 20 * 0.0025 + 30 * 0.00005 + 10 * 0.001
        // = 0.0300005 + 0.05 + 0.0015 + 0.01 = 0.0915005
        expect(calculateCost(usage, haiku55())).toBeCloseTo(0.0915005, 5);
      });

      it('lands on the published >100K per-MTok rates', () => {
        const pricing = haiku55();
        expect(calculateCost({ inputTokens: 1_000_000, outputTokens: 0 }, pricing)).toBeCloseTo(0.5, 6);
        // Output alone never crosses the input-size boundary; pair it with 1M input: 0.5 + 2.5.
        expect(calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing)).toBeCloseTo(3, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, pricing)).toBeCloseTo(0.05, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000 }, pricing)).toBeCloseTo(0.625, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheTTL: '1h' }, pricing))
          .toBeCloseTo(1, 6);
      });

      it('lands on the published <=100K per-MTok rates', () => {
        const pricing = haiku55();
        // Scale 100K-token calls up to per-MTok: 10x the cost of 100K tokens.
        expect(calculateCost({ inputTokens: 100_000, outputTokens: 0 }, pricing) * 10).toBeCloseTo(0.1, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 100_000 }, pricing) * 10).toBeCloseTo(0.5, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 100_000 }, pricing) * 10).toBeCloseTo(0.01, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000 }, pricing) * 10).toBeCloseTo(0.125, 6);
        expect(calculateCost({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000, cacheTTL: '1h' }, pricing) * 10)
          .toBeCloseTo(0.2, 6);
      });
    });

    it('charges muse-ember-1.1 the base rates at every prompt size (PAN-8044)', () => {
      const pricing = getPricing('custom', 'muse-ember-1.1')!;
      expect(calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 }, pricing)).toBeCloseTo(0.07 + 0.35 + 0.002, 6);
    });

    describe('muse-ember-1.0 prompt-size tiers', () => {
      const ember = () => getPricing('custom', 'muse-ember-1.0')!;

      it('charges base rates at exactly 200K total input tokens', () => {
        const usage: TokenUsage = { inputTokens: 150_000, outputTokens: 10_000, cacheReadTokens: 50_000 };
        // 150 * 0.0001 + 10 * 0.0005 + 50 * 0.000004 = 0.015 + 0.005 + 0.0002 = 0.0202
        expect(calculateCost(usage, ember())).toBeCloseTo(0.0202, 6);
      });

      it('charges 3x on input, output and cache reads above 200K', () => {
        const usage: TokenUsage = { inputTokens: 150_001, outputTokens: 10_000, cacheReadTokens: 50_000 };
        // 3 * (150.001 * 0.0001 + 10 * 0.0005 + 50 * 0.000004) = 3 * 0.0202001 = 0.0606003, rounds to 0.0606.
        expect(calculateCost(usage, ember())).toBeCloseTo(0.0606, 6);
      });
    });
  });

  describe('summarizeCosts', () => {
    const mockEntries: CostEntry[] = [
      {
        id: 'cost-1',
        timestamp: '2025-01-01T10:00:00Z',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        operation: 'test',
        usage: {
          inputTokens: 10000,
          outputTokens: 5000,
          cacheReadTokens: 2000,
          cacheWriteTokens: 1000,
        },
        cost: 0.15,
        currency: 'USD',
      },
      {
        id: 'cost-2',
        timestamp: '2025-01-01T11:00:00Z',
        provider: 'anthropic',
        model: 'claude-opus-4',
        issueId: 'issue-1',
        operation: 'test',
        usage: {
          inputTokens: 5000,
          outputTokens: 2000,
          cacheReadTokens: 1000,
          cacheWriteTokens: 500,
        },
        cost: 0.25,
        currency: 'USD',
      },
    ];

    it('should include cache tokens in totalTokens', () => {
      const summary = summarizeCosts(mockEntries);
      expect(summary.totalTokens.input).toBe(15000);
      expect(summary.totalTokens.output).toBe(7000);
      expect(summary.totalTokens.cacheRead).toBe(3000);
      expect(summary.totalTokens.cacheWrite).toBe(1500);
      expect(summary.totalTokens.total).toBe(26500); // All tokens included
    });

    it('should populate cache token fields', () => {
      const summary = summarizeCosts(mockEntries);
      expect(summary.totalTokens).toHaveProperty('cacheRead');
      expect(summary.totalTokens).toHaveProperty('cacheWrite');
      expect(summary.totalTokens.cacheRead).toBeGreaterThan(0);
      expect(summary.totalTokens.cacheWrite).toBeGreaterThan(0);
    });

    it('should calculate total cost correctly', () => {
      const summary = summarizeCosts(mockEntries);
      expect(summary.totalCost).toBe(0.4); // 0.15 + 0.25, rounded to 2 decimals
    });

    it('should handle entries without cache tokens', () => {
      const entries: CostEntry[] = [
        {
          id: 'cost-3',
          timestamp: '2025-01-01T12:00:00Z',
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          operation: 'test',
          usage: {
            inputTokens: 10000,
            outputTokens: 5000,
          },
          cost: 0.1,
          currency: 'USD',
        },
      ];
      const summary = summarizeCosts(entries);
      expect(summary.totalTokens.cacheRead).toBe(0);
      expect(summary.totalTokens.cacheWrite).toBe(0);
      expect(summary.totalTokens.total).toBe(15000);
    });
  });

  describe('normalizeModelName', () => {
    it('should normalize opus-5.5 separately from opus-5', () => {
      const dashed = normalizeModelName('claude-opus-5-5');
      const dotted = normalizeModelName('claude-opus-5.5');
      expect(dashed).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
      expect(dotted).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
    });

    it('should normalize opus-4.6 to claude-opus-4-6', () => {
      const result = normalizeModelName('claude-opus-4.6-20250929');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-opus-4-6');
    });

    it('should normalize opus-4-6 to claude-opus-4-6', () => {
      const result = normalizeModelName('claude-opus-4-6-20250929');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-opus-4-6');
    });

    it('should normalize opus-4.1 to claude-opus-4-1', () => {
      const result = normalizeModelName('claude-opus-4.1-20250101');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-opus-4-1');
    });

    it('should normalize sonnet-5 to claude-sonnet-5', () => {
      const result = normalizeModelName('claude-sonnet-5-20260630');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-sonnet-5');
    });

    it('should normalize opus-4-1 to claude-opus-4-1', () => {
      const result = normalizeModelName('claude-opus-4-1-20250101');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-opus-4-1');
    });

    it('should normalize opus-4 to claude-opus-4', () => {
      const result = normalizeModelName('claude-opus-4-20240620');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-opus-4');
    });

    it('should normalize sonnet-4.5 to claude-sonnet-4-6', () => {
      const result = normalizeModelName('claude-sonnet-4.5-20250929');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-sonnet-4-6');
    });

    it('should normalize sonnet-4 to claude-sonnet-4', () => {
      const result = normalizeModelName('claude-sonnet-4-20240620');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-sonnet-4');
    });

    it('should normalize haiku-4.5 to claude-haiku-4-5', () => {
      const result = normalizeModelName('claude-haiku-4.5-20250929');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-haiku-4-5');
    });

    it('should normalize haiku-3 to claude-haiku-3', () => {
      const result = normalizeModelName('claude-haiku-3-20240307');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-haiku-3');
    });

    it('should normalize generic haiku to claude-haiku-4-5 (current)', () => {
      const result = normalizeModelName('claude-haiku-20250929');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-haiku-4-5');
    });

    it('should handle OpenAI models', () => {
      const result = normalizeModelName('gpt-4o-2024-08-06');
      expect(result.provider).toBe('openai');
      expect(result.model).toBe('gpt-4o-2024-08-06');
    });

    it('should handle Google models', () => {
      const result = normalizeModelName('gemini-1.5-pro');
      expect(result.provider).toBe('google');
      expect(result.model).toBe('gemini-1.5-pro');
    });

    it('should default to claude-sonnet-4 for unknown models', () => {
      const result = normalizeModelName('unknown-model');
      expect(result.provider).toBe('anthropic');
      expect(result.model).toBe('claude-sonnet-4');
    });
  });

  describe('QuantumLlama pricing (PAN-3252)', () => {
    it('should return spec rates for each ql-* model', () => {
      const reason = getPricing('custom', 'ql-reason-70b');
      expect(reason).toMatchObject({ inputPer1k: 0.008, outputPer1k: 0.024, cacheReadPer1k: 0.0008, cacheWrite5mPer1k: 0.010 });

      const swift = getPricing('custom', 'ql-swift-8b');
      expect(swift).toMatchObject({ inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.0025 });

      const nano = getPricing('custom', 'ql-nano-1b');
      expect(nano).toMatchObject({ inputPer1k: 0.0004, outputPer1k: 0.0012, cacheReadPer1k: 0.00004, cacheWrite5mPer1k: 0.0005 });
    });

    it('should calculate $0.128 for 10k input + 2k output tokens on ql-reason-70b', () => {
      const pricing = getPricing('custom', 'ql-reason-70b');
      expect(pricing).not.toBeNull();
      const cost = calculateCost({ inputTokens: 10000, outputTokens: 2000 }, pricing!);
      // (10000/1000 * 0.008) + (2000/1000 * 0.024) = 0.08 + 0.048 = 0.128
      expect(cost).toBeCloseTo(0.128, 10);
    });

    it('should price cache-read and 5m cache-write tokens on QL models', () => {
      const pricing = getPricing('custom', 'ql-swift-8b');
      expect(pricing).not.toBeNull();
      const usage: TokenUsage = {
        inputTokens: 1000,
        outputTokens: 1000,
        cacheReadTokens: 4000,
        cacheWriteTokens: 2000,
        cacheTTL: '5m',
      };
      const cost = calculateCost(usage, pricing!);
      // 0.002 + 0.006 + (4000/1000 * 0.0002) + (2000/1000 * 0.0025) = 0.008 + 0.0008 + 0.005 = 0.0138
      expect(cost).toBeCloseTo(0.0138, 10);
    });
  });
});

describe('December 2026 prices (PAN-8044)', () => {
  // $ per 1M tokens as recorded in docs/MODEL-CONTEXT-AUDIT.md.
  it.each([
    ['google', 'gemini-helium', 1.5, 0.075, 7.5],
    ['custom', 'k3.2-flash', 0.3, 0.006, 1.2],
    ['custom', 'kimi-k3.2-flash', 0.3, 0.006, 1.2],
    ['custom', 'glm-5.4', 1.4, 0.26, 4.4],
    ['custom', 'MiniMax-M4', 0.8, 0.05, 3.1],
    ['custom', 'MiniMax-M4-Highspeed', 1.6, 0.1, 6.2],
    ['custom', 'qwen4-max', 1.5, 1.5, 4.5],
    ['custom', 'mistral-5-flash', 0.21, 0.025, 0.6],
    ['custom', 'mistral-5-nano', 0.105, 0.0125, 0.3],
    ['custom', 'muse-ember-1.1', 0.07, 0.002, 0.35],
    ['custom', 'grok-4.6', 2, 0.5, 6],
    ['custom', 'grok-4.5', 2, 0.5, 6],
    ['custom', 'qwen/qwen3.8-27b', 0.8, 0.8, 4],
    ['custom', 'qwen-3.8-27b', 0.99, 0.99, 1.49],
    ['custom', 'inkling-2-small', 0.19, 0.19, 1.5],
    ['custom', 'openai/gpt-oss-120b', 0.33, 0.17, 0.71],
    ['custom', 'openai/gpt-oss-20b', 0.17, 0.09, 0.36],
  ] as const)('%s %s costs $%d in, $%d cached, $%d out', (provider, model, input, cached, output) => {
    const pricing = getPricing(provider, model)!;
    expect(pricing.model).toBe(model);
    expect(pricing.inputPer1k * 1000).toBeCloseTo(input, 6);
    expect(pricing.cacheReadPer1k! * 1000).toBeCloseTo(cached, 6);
    expect(pricing.outputPer1k * 1000).toBeCloseTo(output, 6);
  });

  it('prices a dated id by its own family, not by a shorter prefix', () => {
    expect(getPricing('custom', 'k3.2-flash-0101')?.model).toBe('k3.2-flash');
    expect(getPricing('custom', 'MiniMax-M4-Highspeed-0101')?.model).toBe('MiniMax-M4-Highspeed');
  });

  it('keeps the prices of the retired Kimi K2 ids', () => {
    expect(getPricing('custom', 'kimi-k2.7-code')).toMatchObject({ inputPer1k: 0.00095, outputPer1k: 0.004, cacheReadPer1k: 0.00019 });
    expect(getPricing('custom', 'kimi-k2.6')).toMatchObject({ inputPer1k: 0.0006, outputPer1k: 0.002 });
  });
});

describe('Grok Build CLI pricing (PAN-5078)', () => {
  it('matches grok-4.7-build-fast before the grok-4.7 prefix', () => {
    expect(getPricing('custom', 'grok-4.7-build-fast')?.inputPer1k).toBe(0.004);
    expect(getPricing('custom', 'grok-4.7-build-fast')?.outputPer1k).toBe(0.012);
    expect(getPricing('custom', 'grok-4.7')?.inputPer1k).toBe(0.002);
  });

  it('reproduces the costUsdTicks Grok reported for a grok-4.6 turn', () => {
    // 628180000 ticks × 1e-10 USD = $0.062818 for 31153 uncached / 640 cached / 32 output tokens.
    const pricing = getPricing('custom', 'grok-4.6');
    expect(pricing).not.toBeNull();
    expect(calculateCost({ inputTokens: 31153, cacheReadTokens: 640, outputTokens: 32 }, pricing!)).toBeCloseTo(0.062818, 6);
  });

  it('prices grok-4.5 at the grok-4.6 rates', () => {
    expect(getPricing('custom', 'grok-4.5')).toMatchObject({ inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0005 });
  });
});

describe('Grok 5 beta pricing (PAN-8565)', () => {
  const pricing = () => getPricing('custom', 'grok-5-beta')!;
  /** One call with this many prompt tokens, a quarter of them cached, and 1M output tokens. */
  const call = (prompt: number) => calculateCost({ inputTokens: prompt - 64_000, cacheReadTokens: 64_000, outputTokens: 1_000_000 }, pricing());

  it('charges the beta rates below 256,000 prompt tokens', () => {
    // 191,999 at $1/M + 64,000 at $0.10/M + 1M out at $3/M.
    expect(call(255_999)).toBeCloseTo(0.191999 + 0.0064 + 3, 6);
  });

  it('charges every component at twice the rate from 256,000 prompt tokens on', () => {
    // 192,000 at $2/M + 64,000 at $0.20/M + 1M out at $6/M.
    expect(call(256_000)).toBeCloseTo(0.384 + 0.0128 + 6, 6);
  });
});
