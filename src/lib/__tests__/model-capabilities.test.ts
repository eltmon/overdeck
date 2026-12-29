import { describe, expect, it } from 'vitest';

import { capabilityClassOf } from '../model-capability-class.js';
import { CLIPROXY_CODEX_CONTEXT_WINDOW, CLIPROXY_GPT56_CONTEXT_WINDOW, CLIPROXY_GPT56_LONG_CONTEXT_WINDOW, getModelEffortLevels, MODEL_CAPABILITIES, modelSupportsSamplingParams } from '../model-capabilities.js';

describe('model capabilities', () => {
  it('locks gpt-5.5 contextWindow to the CLIProxy Codex ceiling', () => {
    const gpt55 = MODEL_CAPABILITIES['gpt-5.5'];
    expect(gpt55).toBeDefined();
    expect(gpt55.contextWindow).toBe(CLIPROXY_CODEX_CONTEXT_WINDOW);
    expect(gpt55.contextWindow).toBe(150_000);
  });

  it('documents the effective CLIProxy ceiling consistently in gpt-5.5 notes', () => {
    const gpt55 = MODEL_CAPABILITIES['gpt-5.5'];
    expect(gpt55.notes).toContain('150K');
    expect(gpt55.notes).not.toContain('200K');
  });

  // PAN-3388: bare ids pin to the 272K billing tier (>272K input bills 2x/1.5x
  // for the full request); [372k] variants opt into the long window.
  it.each(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] as const)(
    'locks %s contextWindow to the GPT-5.6 billing-tier ceiling',
    (model) => {
      const capability = MODEL_CAPABILITIES[model];
      expect(capability).toBeDefined();
      expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);
      expect(capability.contextWindow).toBe(272_000);
    },
  );

  // 2026-11-02 official OpenAI pricing: blend = (input + output) / 2.
  it.each([
    ['gpt-5.6-sol', 17.5],
    ['gpt-5.6-sol[372k]', 17.5],
    ['gpt-5.6-terra', 7],
    ['gpt-5.6-luna', 0.7],
    ['gpt-5.5', 17.5],
    ['gpt-5.5-pro', 105],
    ['gpt-5.2', 7.875],
    ['gpt-5.4-mini', 2.625],
  ] as const)('blends %s at %s $/1M', (model, blend) => {
    expect(MODEL_CAPABILITIES[model].costPer1MTokens).toBe(blend);
  });

  it('records gpt-5.2 at its official 400K window', () => {
    expect(MODEL_CAPABILITIES['gpt-5.2'].contextWindow).toBe(400_000);
  });

  it.each(['gpt-5.6-sol[372k]', 'gpt-5.6-terra[372k]', 'gpt-5.6-luna[372k]'] as const)(
    'locks %s contextWindow to the long-context ceiling',
    (model) => {
      const capability = MODEL_CAPABILITIES[model];
      expect(capability).toBeDefined();
      expect(capability.contextWindow).toBe(CLIPROXY_GPT56_LONG_CONTEXT_WINDOW);
      expect(capability.contextWindow).toBe(372_000);
    },
  );

  it.each(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] as const)(
    'documents the billing tier consistently in %s notes',
    (model) => {
      expect(MODEL_CAPABILITIES[model].notes).toContain('272K');
      expect(MODEL_CAPABILITIES[model].notes).not.toContain('150K');
    },
  );

  // PAN-3057: the harness pin and the capability table are one number. If these
  // drift again, the dashboard meter and the Deacon's proactive compaction score
  // GPT-5.6 agents against a window the harness was never given.
  it.each(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-5.6-sol', 'gpt-5.6-sol[372k]'] as const)(
    'feeds the same window to the harness env exports and the capability table for %s',
    async (model) => {
      const { getClaudeCodeContextPolicyForModel } = await import('../agents/provider-env.js');
      const policy = getClaudeCodeContextPolicyForModel(model);

      expect(policy.maxContextTokens).toBe(MODEL_CAPABILITIES[model].contextWindow);
      expect(policy.autoCompactWindow).toBe(MODEL_CAPABILITIES[model].contextWindow);
    },
  );

  // PAN-4826 D1: contextWindow is the launched window. Claude Code runs bare
  // claude-opus-4-6 / claude-sonnet-4-6 at 200K; raising it to the 1M API window
  // would rescore the context meter and Deacon high-water against 1M (PAN-3057).
  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'] as const)('keeps %s at the 200K Claude Code window', async (model) => {
    const { getClaudeCodeContextPolicyForModel } = await import('../agents/provider-env.js');
    expect(MODEL_CAPABILITIES[model].contextWindow).toBe(200_000);
    // PAN-7458: the capability stays 200K, but no window is exported.
    expect(getClaudeCodeContextPolicyForModel(model)).toEqual({});
  });

  // PAN-3388: the [372k] suffix is Overdeck-side only — the launch door must
  // hand every harness CLI the base API id.
  it('strips the [372k] suffix at the shell-quote launch door', async () => {
    const { shellQuoteModelId } = await import('../model-validation.js');
    expect(shellQuoteModelId('gpt-5.6-sol[372k]')).toBe("'gpt-5.6-sol'");
    expect(shellQuoteModelId('gpt-5.6-terra[372k]')).toBe("'gpt-5.6-terra'");
    expect(shellQuoteModelId('gpt-5.6-luna[372k]')).toBe("'gpt-5.6-luna'");
    // Kimi's [1m] suffix is a real endpoint alias and must pass through.
    expect(shellQuoteModelId('k3[1m]')).toBe("'k3[1m]'");
  });

  // gpt-6-astra: added from the live Codex catalog (`codex debug models`,
  // 2026-09-07 — context_window 272000, max_context_window 872000,
  // supported_in_api true) with pricing from
  // developers.openai.com/api/docs/models/gpt-6-astra ($10 in / $50 out /
  // $1 cached). It shares the GPT-5.6 family's 272K billing tier, so it must
  // resolve to the openai provider and carry the same context pin.
  it('registers gpt-6-astra against the openai provider with the 272K billing-tier pin', async () => {
    const { getProviderForModel } = await import('../providers.js');
    const { getPricing } = await import('../cost.js');
    const { CLIPROXY_GPT56_CONTEXT_WINDOW } = await import('../model-context-windows.js');

    expect(getProviderForModel('gpt-6-astra').name).toBe('openai');

    const capability = MODEL_CAPABILITIES['gpt-6-astra'];
    expect(capability.displayName).toBe('GPT-6 Astra');
    expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);

    const pricing = getPricing('openai', 'gpt-6-astra')!;
    expect(pricing.inputPer1k).toBe(0.01);
    expect(pricing.outputPer1k).toBe(0.05);
    expect(pricing.cacheReadPer1k).toBe(0.001);
  });

  // gpt-6-sol / gpt-6-luna (2026-09-22): Codex 0.157.1 `codex debug models`
  // reports context_window 272000, max_context_window 872000, supported_in_api
  // true. Pricing per developers.openai.com/api/docs/models/gpt-6-sol and
  // /gpt-6-luna: Sol $2 in / $0.20 cached / $10 out, Luna $0.10 / $0.01 / $0.50,
  // with the same >272K-input 2x/1.5x tier as the GPT-5.6 family.
  it.each([
    ['gpt-6-sol', 'GPT-6 Sol', 0.002, 0.0002, 0.01],
    ['gpt-6-luna', 'GPT-6 Luna', 0.0001, 0.00001, 0.0005],
    ['gpt-6.1-sol', 'GPT-6.1 Sol', 0.002, 0.0001, 0.01],
    ['gpt-6.1-terra', 'GPT-6.1 Terra', 0.001, 0.00005, 0.005],
  ] as const)('registers %s against the openai provider with the 272K billing-tier pin', async (model, displayName, input, cached, output) => {
    const { getProviderForModel } = await import('../providers.js');
    const { getPricing } = await import('../cost.js');

    expect(getProviderForModel(model).name).toBe('openai');

    const capability = MODEL_CAPABILITIES[model];
    expect(capability.displayName).toBe(displayName);
    expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);
    expect(capability.maxOutputTokens).toBe(128_000);
    expect(capability.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    const pricing = getPricing('openai', model)!;
    expect(pricing.inputPer1k).toBe(input);
    expect(pricing.cacheReadPer1k).toBe(cached);
    expect(pricing.outputPer1k).toBe(output);
  });

  // PAN-5522: GPT-6.2 Astra and Sol (Codex 0.170.0 catalog, prices from
  // developers.openai.com/api/docs/pricing, checked 2026-11-18). No verified
  // max output, so these rows do not assert maxOutputTokens.
  it.each([
    ['gpt-6.2-astra', 'GPT-6.2 Astra', 24, 0.008, 0.0004, 0.04],
    ['gpt-6.2-sol', 'GPT-6.2 Sol', 6, 0.002, 0.0001, 0.01],
  ] as const)('registers %s against the openai provider with the 272K billing-tier pin', async (model, displayName, blend, input, cached, output) => {
    const { getProviderForModel } = await import('../providers.js');
    const { getPricing } = await import('../cost.js');

    expect(getProviderForModel(model).name).toBe('openai');
    expect(capabilityClassOf(model)).toBe('frontier');

    const capability = MODEL_CAPABILITIES[model];
    expect(capability.displayName).toBe(displayName);
    expect(capability.costPer1MTokens).toBe(blend);
    expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);
    expect(capability.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    const pricing = getPricing('openai', model)!;
    expect(pricing.model).toBe(model);
    expect(pricing.inputPer1k).toBe(input);
    expect(pricing.cacheReadPer1k).toBe(cached);
    expect(pricing.outputPer1k).toBe(output);
  });

  // PAN-6432: GPT-6.3 Astra (Codex 0.177.1 catalog, 2026-12-11). Pricing is asserted in tests/lib/cost.test.ts.
  it('registers gpt-6.3-astra against the openai provider with the 272K billing-tier pin', async () => {
    const { getProviderForModel } = await import('../providers.js');
    expect(getProviderForModel('gpt-6.3-astra').name).toBe('openai');
    expect(capabilityClassOf('gpt-6.3-astra')).toBe('frontier');
    const capability = MODEL_CAPABILITIES['gpt-6.3-astra'];
    expect(capability.displayName).toBe('GPT-6.3 Astra');
    expect(capability.costPer1MTokens).toBe(24);
    expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);
    expect(capability.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(capability.skills).toEqual(MODEL_CAPABILITIES['gpt-6.2-astra'].skills);
  });

  // No [372k] opt-in variant ships for the GPT-6 family: the 372K pin was
  // measured on gpt-5.6-sol only. Guard against adding the id without measuring.
  it.each(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-rosalind', 'gpt-6-astra-law'])('does not surface a %s[372k] variant', async (model) => {
    const { GPT56_LONG_CONTEXT_VARIANTS } = await import('../model-context-windows.js');
    expect(Object.keys(GPT56_LONG_CONTEXT_VARIANTS)).not.toContain(`${model}[372k]`);
    expect((MODEL_CAPABILITIES as Record<string, unknown>)[`${model}[372k]`]).toBeUndefined();
  });

  it.each([
    ['gpt-6-rosalind', 'GPT-6 Rosalind', 45],
    ['gpt-6-astra-law', 'GPT-6 Astra for Law', 30],
  ] as const)('registers %s as an unranked, API-key-only OpenAI domain model on the 272K pin', async (model, displayName, blend) => {
    const { getProviderForModel } = await import('../providers.js');
    expect(getProviderForModel(model).name).toBe('openai');
    const capability = MODEL_CAPABILITIES[model];
    expect(capability.displayName).toBe(displayName);
    expect(capability.costPer1MTokens).toBe(blend);
    expect(capability.contextWindow).toBe(CLIPROXY_GPT56_CONTEXT_WINDOW);
    expect(capability.minTier).toBeUndefined();
    expect(capability.skills['code-generation']).toBe(0);
    expect(capabilityClassOf(model)).toBe('frontier');
  });

  it('exposes QuantumLlama capabilities with spec display names and windows (PAN-3252)', () => {
    const nano = MODEL_CAPABILITIES['ql-nano-1b'];
    expect(nano.displayName).toBe('QL Nano 1B');
    expect(nano.contextWindow).toBe(32000);
    expect(nano.maxOutputTokens).toBe(4096);

    const reason = MODEL_CAPABILITIES['ql-reason-70b'];
    expect(reason.displayName).toBe('QL Reason 70B');
    expect(reason.contextWindow).toBe(200000);
    expect(reason.maxOutputTokens).toBe(16384);

    const swift = MODEL_CAPABILITIES['ql-swift-8b'];
    expect(swift.displayName).toBe('QL Swift 8B');
    expect(swift.contextWindow).toBe(128000);
    expect(swift.maxOutputTokens).toBe(8192);
  });

  // PAN-4327: Sonnet 5+, Opus 4.7+ and Fable reject non-default sampling params.
  it.each([
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-fable-5',
    'claude-opus-5-6',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-sonnet-5-6',
    'claude-sonnet-5',
    'claude-haiku-5-5',
  ])('modelSupportsSamplingParams returns false for %s', (model) => {
    expect(modelSupportsSamplingParams(model)).toBe(false);
  });

  it.each([
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-haiku-4-5',
    'claude-haiku-4-5-20251001',
    'gpt-4.1-nano',
    'not-a-model',
  ])('modelSupportsSamplingParams returns true for %s', (model) => {
    expect(modelSupportsSamplingParams(model)).toBe(true);
  });

  it('registers Claude Fable 5.2 as a frontier 1M-context model superseding Fable 5.1', () => {
    const fable52 = MODEL_CAPABILITIES['claude-fable-5-2'];
    expect(fable52).toMatchObject({
      model: 'claude-fable-5-2',
      provider: 'anthropic',
      displayName: 'Claude Fable 5.2',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsSamplingParams: false,
      minClaudeCodeVersion: '2.1.321',
      costPer1MTokens: 24,
    });
    expect(capabilityClassOf('claude-fable-5-2')).toBe('frontier');
  });

  it('registers Claude Opus 5.6 and Claude Sonnet 5.6 (PAN-7017)', () => {
    const opus56 = MODEL_CAPABILITIES['claude-opus-5-6'];
    expect(opus56).toMatchObject({
      model: 'claude-opus-5-6',
      provider: 'anthropic',
      displayName: 'Claude Opus 5.6',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsSamplingParams: false,
      minClaudeCodeVersion: '2.1.354',
      costPer1MTokens: 12,
    });
    expect(opus56.skills).toEqual(MODEL_CAPABILITIES['claude-opus-5-5'].skills);
    expect(capabilityClassOf('claude-opus-5-6')).toBe('frontier');

    const sonnet56 = MODEL_CAPABILITIES['claude-sonnet-5-6'];
    expect(sonnet56).toMatchObject({
      model: 'claude-sonnet-5-6',
      provider: 'anthropic',
      displayName: 'Claude Sonnet 5.6',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsSamplingParams: false,
      minClaudeCodeVersion: '2.1.354',
      costPer1MTokens: 6,
    });
    expect(sonnet56.skills).toEqual(MODEL_CAPABILITIES['claude-sonnet-5-5'].skills);
    expect(capabilityClassOf('claude-sonnet-5-6')).toBe('workhorse');
  });

  it('registers Claude Haiku 5.5 as a small 1M-context model alongside Haiku 4.5', () => {
    const haiku55 = MODEL_CAPABILITIES['claude-haiku-5-5'];
    expect(haiku55).toMatchObject({
      model: 'claude-haiku-5-5',
      provider: 'anthropic',
      displayName: 'Claude Haiku 5.5',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsSamplingParams: false,
      minClaudeCodeVersion: '2.1.293',
      costPer1MTokens: 0.3,
    });
    expect(haiku55.skills.speed).toBe(96);
    expect(haiku55.skills['context-length']).toBe(95);
    expect(capabilityClassOf('claude-haiku-5-5')).toBe('small');
    expect(MODEL_CAPABILITIES['claude-haiku-4-5'].contextWindow).toBe(200000);
  });

  it('registers Gemini 4 Argon as a frontier Google model with low/medium/high thinking', () => {
    expect(MODEL_CAPABILITIES['gemini-4-argon']).toMatchObject({
      model: 'gemini-4-argon',
      provider: 'google',
      displayName: 'Gemini 4 Argon (deprecated)',
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      effortLevels: ['low', 'medium', 'high'],
      supportsSamplingParams: false,
      costPer1MTokens: 12,
    });
    expect(capabilityClassOf('gemini-4-argon')).toBe('frontier');
    expect(modelSupportsSamplingParams('gemini-4-argon')).toBe(false);
  });

  it.each([
    ['gemini-4-neon', 9, ['low', 'medium', 'high', 'xhigh'], 'frontier'],
    ['gemini-4-carbon', 12, ['low', 'medium', 'high'], 'frontier'],
    ['gemini-4-hydrogen', 4.5, ['low', 'medium', 'high', 'xhigh'], 'workhorse'],
  ] as const)('registers %s as a Google model with cost %f and effort levels %j', (id, cost, effortLevels, capClass) => {
    expect(MODEL_CAPABILITIES[id]).toMatchObject({
      model: id,
      provider: 'google',
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      supportsSamplingParams: false,
      costPer1MTokens: cost,
    });
    expect(getModelEffortLevels(id)).toEqual(effortLevels);
    expect(capabilityClassOf(id)).toBe(capClass);
  });

  it.each([
    ['gemini-4-neon', 'claude-sonnet-5-5'],
    ['gemini-4-carbon', 'claude-sonnet-5-5'],
    ['gemini-4-hydrogen', 'claude-haiku-4-5'],
  ] as const)('routes %s to google and falls back to %s', async (id, fallback) => {
    const { getModelProvider, getFallbackModel, getModelsByProvider } = await import('../model-fallback.js');
    expect(getModelProvider(id)).toBe('google');
    expect(getFallbackModel(id, 'claude-sonnet-5-5')).toBe(fallback);
    expect(getModelsByProvider('google')).toHaveLength(15);
  });
});
