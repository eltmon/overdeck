import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelProvider, getModelProvider, getModelsByProvider, isProviderEnabled, applyFallback, getFallbackModel, getAvailableModels  } from '../../src/lib/model-fallback.js';
import { ModelId } from '../../src/lib/settings.js';
import { hasModelCapability, getModelCapability, getModelEffortLevels, MODEL_CAPABILITIES, modelSupportsImages } from '../../src/lib/model-capabilities.js';
import type { EffortLevel } from '../../src/lib/model-capability-types.js';
import { DEFAULT_CONFIG } from '../../src/lib/config-yaml/defaults.js';

// The documented default for models.provider_fallback_model.
const PROVIDER_FALLBACK = DEFAULT_CONFIG.providerFallbackModel;

// Moved here from src/lib/model-fallback.ts, which no production code called (PAN-3958 CH-8).
/**
 * Filter a list of models to only those available with enabled providers
 *
 * @param models List of models to filter
 * @param enabledProviders Set of enabled provider names
 * @returns Filtered list of models
 */
function filterAvailableModelsSync(
  models: ModelId[],
  enabledProviders: Set<ModelProvider>
): ModelId[] {
  return models.filter((modelId) => {
    const provider = getModelProvider(modelId);
    return isProviderEnabled(provider, enabledProviders);
  });
}

// Moved here from src/lib/model-fallback.ts, which no production code called (PAN-3958 CH-8).
/**
 * Check if a model requires an external API key
 */
function requiresExternalKeySync(modelId: ModelId | string): boolean {
  return getModelProvider(modelId) !== 'anthropic';
}

// Moved here from src/lib/model-capabilities.ts, which no production code called (PAN-3958 CH-8).
/**
 * Whether a model accepts the given effort level. Returns true when the model
 * has no enumerated effort levels (permissive fallback — see {@link getModelEffortLevels}).
 */
function modelSupportsEffortSync(model: ModelId | string, effort: EffortLevel): boolean {
  const levels = getModelEffortLevels(model);
  return levels === undefined || levels.length === 0 || levels.includes(effort);
}

describe('model-fallback', () => {
  // Spy on console.warn to test warning logs
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  describe('getModelProvider', () => {
    it('should return anthropic for Claude models', () => {
      expect(getModelProvider('claude-opus-4-6')).toBe('anthropic');
      expect(getModelProvider('claude-sonnet-4-5')).toBe('anthropic');
      expect(getModelProvider('claude-haiku-4-5')).toBe('anthropic');
    });

    it('should return openai for OpenAI models', () => {
      expect(getModelProvider('gpt-5.3-codex')).toBe('openai');
      expect(getModelProvider('o3-deep-research')).toBe('openai');
      expect(getModelProvider('gpt-4o')).toBe('openai');
      expect(getModelProvider('gpt-4o-mini')).toBe('openai');
    });

    it('should return google for Gemini models', () => {
      expect(getModelProvider('gemini-4-argon')).toBe('google');
      expect(getModelProvider('gemini-4-neon')).toBe('google');
      expect(getModelProvider('gemini-4-carbon')).toBe('google');
      expect(getModelProvider('gemini-4-hydrogen')).toBe('google');
      expect(getModelProvider('gemini-3-pro-preview')).toBe('google');
      expect(getModelProvider('gemini-3-flash-preview')).toBe('google');
    });

    it('should return nous for Nous Portal models', () => {
      expect(getModelProvider('qwen/qwen3.6-plus')).toBe('nous');
    });
  });

  describe('requiresExternalKey', () => {
    it('should return false for Anthropic models', () => {
      expect(requiresExternalKeySync('claude-opus-4-6')).toBe(false);
      expect(requiresExternalKeySync('claude-sonnet-4-5')).toBe(false);
      expect(requiresExternalKeySync('claude-haiku-4-5')).toBe(false);
    });

    it('should return true for OpenAI models', () => {
      expect(requiresExternalKeySync('gpt-5.3-codex')).toBe(true);
      expect(requiresExternalKeySync('gpt-4o')).toBe(true);
    });

    it('should return true for Google models', () => {
      expect(requiresExternalKeySync('gemini-3-pro-preview')).toBe(true);
      expect(requiresExternalKeySync('gemini-3-flash-preview')).toBe(true);
    });

    it('should return true for Nous Portal models', () => {
      expect(requiresExternalKeySync('qwen/qwen3.6-plus')).toBe(true);
    });
  });

  describe('getModelsByProvider', () => {
    it('should return all Anthropic models', () => {
      const models = getModelsByProvider('anthropic');
      expect(models).toContain('claude-fable-5-2');
      expect(models).toContain('claude-fable-5');
      expect(models).toContain('claude-opus-5-6');
      expect(models).toContain('claude-opus-5-5');
      expect(models).toContain('claude-opus-5');
      expect(models).toContain('claude-opus-4-8');
      expect(models).toContain('claude-opus-4-7');
      expect(models).toContain('claude-opus-4-6');
      expect(models).toContain('claude-sonnet-5-6');
      expect(models).toContain('claude-sonnet-5-5');
      expect(models).toContain('claude-sonnet-5');
      expect(models).toContain('claude-sonnet-4-6');
      expect(models).toContain('claude-sonnet-4-5');
      expect(models).toContain('claude-haiku-4-5');
      expect(models).toContain('claude-haiku-5-5');
      expect(models).toHaveLength(16);
    });

    it('should return all OpenAI models', () => {
      const models = getModelsByProvider('openai');
      expect(models).toContain('gpt-5.6-sol');
      expect(models).toContain('gpt-5.6-terra');
      expect(models).toContain('gpt-5.6-luna');
      expect(models).toContain('gpt-5.5');
      expect(models).toContain('gpt-5.5-pro');
      expect(models).toContain('gpt-5.4');
      expect(models).toContain('gpt-5.4-mini');
      expect(models).toContain('gpt-5.4-pro');
      expect(models).toContain('gpt-5.3-codex');
      expect(models).toContain('gpt-5.3-codex-spark');
      expect(models).toContain('gpt-5.2');
      expect(models).toContain('o3');
      expect(models).toContain('o4-mini');
      expect(models).toContain('o3-deep-research'); // legacy
      expect(models).toContain('gpt-4o'); // legacy
      expect(models).toContain('gpt-4o-mini'); // legacy
      expect(models).toContain('gpt-6-astra');
      expect(models).toContain('gpt-6-sol');
      expect(models).toContain('gpt-6-luna');
      expect(models).toContain('gpt-6.1-sol');
      expect(models).toContain('gpt-6.1-terra');
      expect(models).toContain('gpt-6-rosalind');
      expect(models).toContain('gpt-6-astra-law');
      expect(models).toContain('gpt-6.2-astra');
      expect(models).toContain('gpt-6.2-sol');
      expect(models).toContain('gpt-6.3-astra');
      expect(models).toHaveLength(26);
    });

    it('should return all Google models', () => {
      const models = getModelsByProvider('google');
      expect(models).toContain('gemini-4-argon');
      expect(models).toContain('gemini-4-neon');
      expect(models).toContain('gemini-4-carbon');
      expect(models).toContain('gemini-4-hydrogen');
      expect(models).toContain('gemini-3.1-pro-preview');
      expect(models).toContain('gemini-3-flash-preview');
      expect(models).toContain('gemini-3.1-flash-lite-preview');
      expect(models).toContain('gemini-3.1-flash-lite');
      expect(models).toContain('gemini-3.6-flash');
      expect(models).toContain('gemini-3-pro-preview'); // legacy
      expect(models).toContain('gemini-2.5-pro'); // legacy
      expect(models).toContain('gemini-2.5-flash'); // legacy
      expect(models).toHaveLength(15);
    });

    it('should return all Nous Portal models', () => {
      const models = getModelsByProvider('nous');
      expect(models).toEqual(['qwen/qwen3.6-plus']);
    });
  });

  describe('isProviderEnabled', () => {
    it('respects enabledProviders set for all providers including Anthropic', () => {
      expect(isProviderEnabled('anthropic', new Set())).toBe(false);
      expect(isProviderEnabled('anthropic', new Set<ModelProvider>(['anthropic']))).toBe(true);
      expect(isProviderEnabled('anthropic', new Set<ModelProvider>(['openai']))).toBe(false);
    });

    it('should return true if provider is in enabled set', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai']);
      expect(isProviderEnabled('openai', enabled)).toBe(true);
    });

    it('should return false if provider not in enabled set', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(isProviderEnabled('openai', enabled)).toBe(false);
      expect(isProviderEnabled('google', enabled)).toBe(false);
    });
  });

  describe('Anthropic-disabled provider behavior', () => {
    it('filterAvailableModels excludes Claude models when Anthropic is disabled', () => {
      const noAnthropic = new Set<ModelProvider>(['openai']);
      const filtered = filterAvailableModelsSync(
        ['claude-opus-4-6', 'claude-sonnet-5', 'gpt-5.4'] as ModelId[],
        noAnthropic
      );
      expect(filtered).not.toContain('claude-opus-4-6');
      expect(filtered).not.toContain('claude-sonnet-5');
      expect(filtered).toContain('gpt-5.4');
    });

    it('getAvailableModels excludes Claude models when Anthropic is disabled', () => {
      const noAnthropic = new Set<ModelProvider>(['openai']);
      const available = getAvailableModels(noAnthropic);
      for (const model of available) {
        expect(getModelProvider(model)).not.toBe('anthropic');
      }
    });

    it('applyFallback does not fall back to Anthropic when Anthropic is disabled (MiniMax-only)', () => {
      // Regression: with anthropic=false and minimax=true, a disabled-provider model must NOT
      // silently rewrite to claude-sonnet-5. The original model is returned with a warning.
      const minimaxOnly = new Set<ModelProvider>(['minimax']);
      // minimax-m2.7 is enabled — should pass through unchanged
      expect(applyFallback('minimax-m2.7' as ModelId, minimaxOnly, PROVIDER_FALLBACK)).toBe('minimax-m2.7');
      // gpt-5.4 is disabled (openai not in set) AND Anthropic is also disabled —
      // must NOT return claude-sonnet-5
      const result = applyFallback('gpt-5.4' as ModelId, minimaxOnly, PROVIDER_FALLBACK);
      expect(getModelProvider(result)).not.toBe('anthropic');
    });

    it('applyFallback falls back to Anthropic when Anthropic IS enabled and provider is disabled', () => {
      // Standard path: openai disabled, anthropic enabled → Anthropic fallback applied
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-5.4' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });
  });

  describe('applyFallback', () => {
    it('should return original model if provider is enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai']);
      expect(applyFallback('gpt-5.3-codex', enabled, PROVIDER_FALLBACK)).toBe('gpt-5.3-codex');
      expect(applyFallback('claude-opus-4-6', enabled, PROVIDER_FALLBACK)).toBe('claude-opus-4-6');
    });

    it('should fallback GPT-5.2 Codex to Sonnet', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-5.3-codex', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('should fallback O3 Deep Research to Sonnet', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('o3-deep-research', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('should fallback GPT-4o to Sonnet', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-4o', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('should fallback GPT-4o-mini to Haiku', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-4o-mini', enabled, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should fallback Gemini Pro to Sonnet', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gemini-3-pro-preview', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('should fallback Gemini Flash to Haiku', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gemini-3-flash-preview', enabled, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should log warning when applying fallback', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      applyFallback('gpt-5.3-codex', enabled, PROVIDER_FALLBACK);

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Model gpt-5.3-codex requires openai API key')
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('falling back to claude-sonnet-5')
      );
    });

    it('should not log warning when provider is enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai']);
      applyFallback('gpt-5.3-codex', enabled, PROVIDER_FALLBACK);

      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it('should always return Anthropic models unchanged', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('claude-opus-4-6', enabled, PROVIDER_FALLBACK)).toBe('claude-opus-4-6');
      expect(applyFallback('claude-sonnet-4-5', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-4-5');
      expect(applyFallback('claude-haiku-4-5', enabled, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });
  });

  describe('getFallbackModel', () => {
    it('substitutes the configured provider_fallback_model for an unmapped model, never a literal', () => {
      const unmapped = 'some-org/unmapped-model:free' as ModelId;
      expect(getFallbackModel(unmapped, 'claude-haiku-4-5')).toBe('claude-haiku-4-5');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(applyFallback(unmapped, new Set<ModelProvider>(['anthropic']), 'claude-haiku-4-5')).toBe('claude-haiku-4-5');
      warn.mockRestore();
    });

    it('reads models.provider_fallback_model from config, defaulting in DEFAULT_CONFIG', async () => {
      const { mergeConfigs } = await import('../../src/lib/config-yaml/merge.js');
      expect(mergeConfigs(null).config.providerFallbackModel).toBe('claude-sonnet-5-5');
      expect(mergeConfigs({ models: { provider_fallback_model: 'claude-haiku-4-5' } }).config.providerFallbackModel)
        .toBe('claude-haiku-4-5');
    });

    it('should return Anthropic models unchanged', () => {
      expect(getFallbackModel('claude-opus-4-6', PROVIDER_FALLBACK)).toBe('claude-opus-4-6');
      expect(getFallbackModel('claude-sonnet-4-5', PROVIDER_FALLBACK)).toBe('claude-sonnet-4-5');
      expect(getFallbackModel('claude-haiku-4-5', PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should return fallback for OpenAI models', () => {
      expect(getFallbackModel('gpt-5.3-codex', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('o3-deep-research', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gpt-4o', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gpt-4o-mini', PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should return fallback for Google models', () => {
      expect(getFallbackModel('gemini-4-argon', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gemini-4-neon', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gemini-4-carbon', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gemini-4-hydrogen', PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
      expect(getFallbackModel('gemini-3-pro-preview', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('gemini-3-flash-preview', PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should return fallback for Nous Portal models', () => {
      expect(getFallbackModel('qwen/qwen3.6-plus', PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });
  });


  describe('filterAvailableModels', () => {
    it('should include Anthropic models when only Anthropic enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      const models: ModelId[] = [
        'claude-opus-4-6',
        'gpt-5.3-codex',
        'gemini-3-pro-preview',
      ];

      const filtered = filterAvailableModelsSync(models, enabled);
      expect(filtered).toContain('claude-opus-4-6');
      expect(filtered).not.toContain('gpt-5.3-codex');
      expect(filtered).not.toContain('gemini-3-pro-preview');
    });

    it('should include all models when all providers enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai', 'google']);
      const models: ModelId[] = [
        'claude-opus-4-6',
        'gpt-5.3-codex',
        'gemini-3-pro-preview',
      ];

      const filtered = filterAvailableModelsSync(models, enabled);
      expect(filtered).toEqual(models);
    });

    it('should filter based on enabled providers', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai']);
      const models: ModelId[] = [
        'claude-opus-4-6',
        'gpt-5.3-codex',
        'gemini-3-pro-preview',
      ];

      const filtered = filterAvailableModelsSync(models, enabled);
      expect(filtered).toContain('claude-opus-4-6');
      expect(filtered).toContain('gpt-5.3-codex');
      expect(filtered).not.toContain('gemini-3-pro-preview');
    });
  });

  describe('getAvailableModels', () => {
    it('should return only Anthropic models when only Anthropic enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      const models = getAvailableModels(enabled);

      expect(models).toContain('claude-fable-5-2');
      expect(models).toContain('claude-fable-5');
      expect(models).toContain('claude-opus-5-6');
      expect(models).toContain('claude-opus-5-5');
      expect(models).toContain('claude-opus-5');
      expect(models).toContain('claude-opus-4-8');
      expect(models).toContain('claude-opus-4-7');
      expect(models).toContain('claude-opus-4-6');
      expect(models).toContain('claude-sonnet-5-6');
      expect(models).toContain('claude-sonnet-5-5');
      expect(models).toContain('claude-sonnet-5');
      expect(models).toContain('claude-sonnet-4-6');
      expect(models).not.toContain('claude-sonnet-4-5');
      expect(models).toContain('claude-haiku-4-5');
      expect(models).toContain('claude-haiku-5-5');
      expect(models).toHaveLength(15);
    });

    it('should return all models when all providers enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai', 'google', 'kimi']);
      const models = getAvailableModels(enabled);

      expect(models.length).toBe(52); // 15 Anthropic + 16 OpenAI + 10 Google + 11 Kimi
    });

    it('should include OpenAI models when OpenAI enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'openai']);
      const models = getAvailableModels(enabled);

      expect(models).toContain('gpt-6-astra');
      expect(models).toContain('gpt-6-sol');
      expect(models).toContain('gpt-6-luna');
      expect(models).toContain('gpt-6.1-sol');
      expect(models).toContain('gpt-6.1-terra');
      expect(models).toContain('gpt-6.2-astra');
      expect(models).toContain('gpt-6.2-sol');
      expect(models).toContain('gpt-6.3-astra');
      expect(models).toContain('gpt-5.6-sol');
      expect(models).toContain('gpt-5.6-terra');
      expect(models).toContain('gpt-5.6-luna');
      expect(models).not.toContain('gpt-5.5');
      expect(models).not.toContain('gpt-5.4');
      expect(models).not.toContain('o3');
      expect(models).not.toContain('gpt-5.3-codex');
      expect(models).not.toContain('gpt-4o');
      expect(models.length).toBe(31); // 15 Anthropic + 16 current OpenAI
    });

    it('should include Google models when Google enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'google']);
      const models = getAvailableModels(enabled);

      expect(models).not.toContain('gemini-4-argon');
      expect(models).toContain('gemini-4-neon');
      expect(models).toContain('gemini-4-carbon');
      expect(models).toContain('gemini-4-hydrogen');
      expect(models).toContain('gemini-3.1-pro-preview');
      expect(models).toContain('gemini-3-flash-preview');
      expect(models).toContain('gemini-3.6-flash');
      expect(models).not.toContain('gemini-3.1-flash-lite-preview');
      expect(models).toContain('gemini-3.1-flash-lite');
      expect(models).not.toContain('gemini-2.5-pro');
      expect(models).not.toContain('gemini-2.5-flash');
      expect(models.length).toBe(25); // 15 Anthropic + 10 current Google
    });
  });

  describe('fallback strategy validation', () => {
    it('should map premium models to Sonnet', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-5.3-codex', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(applyFallback('o3-deep-research', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(applyFallback('gemini-3-pro-preview', enabled, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('should map economy models to Haiku', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('gpt-4o-mini', enabled, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
      expect(applyFallback('gemini-3-flash-preview', enabled, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('should never fallback to Opus by default', () => {
      const enabled = new Set<ModelProvider>(['anthropic']);
      const allModels: ModelId[] = [
        'gpt-5.3-codex',
        'o3-deep-research',
        'gpt-4o',
        'gpt-4o-mini',
        'gemini-3-pro-preview',
        'gemini-3-flash-preview',
      ];

      allModels.forEach((model) => {
        const fallback = applyFallback(model, enabled, PROVIDER_FALLBACK);
        expect(fallback).not.toBe('claude-opus-4-6');
      });
    });
  });

  describe('newly introduced model catalog regression (PAN-540)', () => {
    it('glm-4.7 is recognized as zai provider', () => {
      expect(getModelProvider('glm-4.7' as ModelId)).toBe('zai');
      expect(getModelProvider('glm-4.7-flash' as ModelId)).toBe('zai');
    });

    it('glm-4.7 requires external key', () => {
      expect(requiresExternalKeySync('glm-4.7' as ModelId)).toBe(true);
      expect(requiresExternalKeySync('glm-4.7-flash' as ModelId)).toBe(true);
    });

    it('glm-4.7 appears in getModelsByProvider for zai', () => {
      const zaiModels = getModelsByProvider('zai');
      expect(zaiModels).toContain('glm-5.2');
      expect(zaiModels).toContain('glm-4.7');
      expect(zaiModels).toContain('glm-4.7-flash');
      expect(zaiModels).toContain('glm-5.1');
    });

    it('glm-4.7 falls back to Sonnet and glm-4.7-flash falls back to Haiku when zai is disabled', () => {
      // glm-4.7 is strong-tier (like Sonnet), glm-4.7-flash is economy-tier (like Haiku).
      // Explicit FALLBACK_MAP entries ensure tier-correct results regardless of the
      // MODEL_DEPRECATIONS chain (which previously mapped both through glm-5.1 → Sonnet).
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('glm-4.7' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(applyFallback('glm-4.7-flash' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });

    it('glm-4.7 stays when zai is enabled', () => {
      const zaiEnabled = new Set<ModelProvider>(['zai']);
      expect(applyFallback('glm-4.7' as ModelId, zaiEnabled, PROVIDER_FALLBACK)).toBe('glm-4.7');
    });

    it('kimi-k2 is recognized as kimi provider', () => {
      expect(getModelProvider('kimi-k2' as ModelId)).toBe('kimi');
    });

    it('kimi-k2 falls back to Sonnet when kimi is disabled', () => {
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('kimi-k2' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('kimi-k2.7-code is recognized as kimi provider', () => {
      expect(getModelProvider('kimi-k2.7-code' as ModelId)).toBe('kimi');
    });

    it('kimi-k2.7-code falls back to Sonnet when kimi is disabled', () => {
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('kimi-k2.7-code' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('K3 model ids are recognized as kimi provider models', () => {
      expect(getModelProvider('k3' as ModelId)).toBe('kimi');
      expect(getModelProvider('k3[1m]' as ModelId)).toBe('kimi');
    });

    it('K3 model ids fall back to Sonnet when kimi is disabled', () => {
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('k3' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(applyFallback('k3[1m]' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('K3 capabilities pin the standard and 1M context windows', () => {
      expect(hasModelCapability('k3')).toBe(true);
      expect(hasModelCapability('k3[1m]')).toBe(true);
      expect(getModelCapability('k3').contextWindow).toBe(262144);
      expect(getModelCapability('k3[1m]').contextWindow).toBe(1048576);
    });

    it('K3.1 Pro model ids are recognized as kimi provider models and fall back to Sonnet', () => {
      expect(getModelProvider('k3.1-pro' as ModelId)).toBe('kimi');
      expect(getModelProvider('k3.1-pro-highspeed' as ModelId)).toBe('kimi');
      expect(getFallbackModel('k3.1-pro' as ModelId, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('k3.1-pro-highspeed' as ModelId, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('glm-5.2 is recognized as zai provider', () => {
      expect(getModelProvider('glm-5.2' as ModelId)).toBe('zai');
      expect(requiresExternalKeySync('glm-5.2' as ModelId)).toBe(true);
    });

    it('glm-5.2 falls back to Sonnet when zai is disabled', () => {
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('glm-5.2' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('glm-5.2 stays when zai is enabled', () => {
      const zaiEnabled = new Set<ModelProvider>(['zai']);
      expect(applyFallback('glm-5.2' as ModelId, zaiEnabled, PROVIDER_FALLBACK)).toBe('glm-5.2');
    });

    it('glm-5.2 is a known model capability', () => {
      expect(hasModelCapability('glm-5.2')).toBe(true);
    });

    it('glm-5.2 exposes only high and max effort levels', () => {
      expect(getModelEffortLevels('glm-5.2')).toEqual(['high', 'max']);
      expect(modelSupportsEffortSync('glm-5.2', 'high')).toBe(true);
      expect(modelSupportsEffortSync('glm-5.2', 'max')).toBe(true);
      expect(modelSupportsEffortSync('glm-5.2', 'low')).toBe(false);
      expect(modelSupportsEffortSync('glm-5.2', 'medium')).toBe(false);
      expect(modelSupportsEffortSync('glm-5.2', 'xhigh')).toBe(false);
    });

    // PAN-1956: contextWindow must reflect the 1M *input* context, not the 128K
    // max *output* token limit. 128000 was the output cap misread as input.
    it('glm-5.2 contextWindow is 1M input context (PAN-1956)', () => {
      expect(MODEL_CAPABILITIES['glm-5.2'].contextWindow).toBe(1000000);
      expect(MODEL_CAPABILITIES['glm-5.2'].contextWindow).not.toBe(128000);
    });

    // PAN-1956 / PAN-1685: GLM-5.2 is text-only per Z.AI's spec table
    // (Input Modalities: Text); vision is a separate model line (GLM-5V-Turbo).
    it('glm-5.2 is text-only (supportsImages false)', () => {
      expect(MODEL_CAPABILITIES['glm-5.2'].supportsImages).toBe(false);
      expect(modelSupportsImages('glm-5.2')).toBe(false);
    });

    // PAN-1956 (GLM-5.1, same bug pattern as GLM-5.2): contextWindow must reflect
    // the 200K *input* context, not the 128K max *output* token limit.
    it('glm-5.1 contextWindow is 200K input context (PAN-1956)', () => {
      expect(MODEL_CAPABILITIES['glm-5.1'].contextWindow).toBe(200000);
      expect(MODEL_CAPABILITIES['glm-5.1'].contextWindow).not.toBe(128000);
    });

    // PAN-1956 / PAN-1685: GLM-5.1 is text-only per Z.AI's spec table and its
    // own research artifact (docs/research/glm-5.1-work-type-fit.md).
    it('glm-5.1 is text-only (supportsImages false)', () => {
      expect(MODEL_CAPABILITIES['glm-5.1'].supportsImages).toBe(false);
      expect(modelSupportsImages('glm-5.1')).toBe(false);
    });

    // PAN-1956: costPer1MTokens is the documented avg of input/output
    // ($1.4 in / $4.4 out → $2.9 per docs.z.ai/guides/overview/pricing).
    it('glm-5.2 costPer1MTokens reflects verified Z.AI pricing (PAN-1956)', () => {
      expect(MODEL_CAPABILITIES['glm-5.2'].costPer1MTokens).toBe(2.9);
      expect(MODEL_CAPABILITIES['glm-5.2'].costPer1MTokens).not.toBe(2);
    });

    it('glm-5.1 costPer1MTokens reflects verified Z.AI pricing (PAN-1956)', () => {
      expect(MODEL_CAPABILITIES['glm-5.1'].costPer1MTokens).toBe(2.9);
      expect(MODEL_CAPABILITIES['glm-5.1'].costPer1MTokens).not.toBe(2);
    });

    it('claude-opus-4-7 is recognized as anthropic provider', () => {
      expect(getModelProvider('claude-opus-4-7')).toBe('anthropic');
      expect(requiresExternalKeySync('claude-opus-4-7')).toBe(false);
    });

    it('retired GLM models stay out of available selections when zai is enabled', () => {
      const enabled = new Set<ModelProvider>(['anthropic', 'zai']);
      const models = getAvailableModels(enabled);
      expect(models).toContain('glm-5.2');
      expect(models).not.toContain('glm-4.7');
      expect(models).not.toContain('glm-4.7-flash');
      expect(models).toContain('glm-5.1');
    });

    it('grok-build-0.1 is recognized as xai provider', () => {
      expect(getModelProvider('grok-build-0.1' as ModelId)).toBe('xai');
    });

    it('grok-build-0.1 falls back to Sonnet when xai is disabled', () => {
      const anthropicOnly = new Set<ModelProvider>(['anthropic']);
      expect(applyFallback('grok-build-0.1' as ModelId, anthropicOnly, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
    });

    it('grok-build-0.1 is a known model capability', () => {
      expect(hasModelCapability('grok-build-0.1')).toBe(true);
    });
  });

  describe('QuantumLlama (PAN-3252)', () => {
    it('resolves ql-* models to the quantumllama provider', () => {
      expect(getModelProvider('ql-reason-70b')).toBe('quantumllama');
      expect(getModelProvider('ql-swift-8b')).toBe('quantumllama');
      expect(getModelProvider('ql-nano-1b')).toBe('quantumllama');
    });

    it('resolves unlisted ql-* ids via the prefix heuristic', () => {
      expect(getModelProvider('ql-future-model')).toBe('quantumllama');
    });


    it('getAvailableModels includes ql-* models only when quantumllama is enabled', () => {
      const withQl = getAvailableModels(new Set<ModelProvider>(['anthropic', 'quantumllama']));
      expect(withQl).toEqual(expect.arrayContaining(['ql-reason-70b', 'ql-swift-8b', 'ql-nano-1b']));

      const withoutQl = getAvailableModels(new Set<ModelProvider>(['anthropic']));
      expect(withoutQl).not.toContain('ql-reason-70b');
      expect(withoutQl).not.toContain('ql-swift-8b');
      expect(withoutQl).not.toContain('ql-nano-1b');
    });

    it('falls back to Sonnet for ql-reason-70b and Haiku for ql-nano-1b', () => {
      expect(getFallbackModel('ql-reason-70b' as ModelId, PROVIDER_FALLBACK)).toBe('claude-sonnet-5-5');
      expect(getFallbackModel('ql-nano-1b' as ModelId, PROVIDER_FALLBACK)).toBe('claude-haiku-4-5');
    });
  });
});
