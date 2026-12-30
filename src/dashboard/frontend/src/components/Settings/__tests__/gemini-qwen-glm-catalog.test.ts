import { describe, it, expect } from 'vitest';

import { findModelDef, MODELS_BY_PROVIDER, modelSupportsImages } from '../modelCatalog';
import { getFriendlyModelName } from '../../../lib/dashboard-utils';

describe('November 2026 Gemini, Qwen and GLM catalog refresh (PAN-4827)', () => {
  it('registers the GA Gemini 3.1 Flash Lite and the new Gemini 3.6 Flash, dropping the preview id', () => {
    const group = MODELS_BY_PROVIDER.google;
    expect(group).toBeDefined();

    const byId = Object.fromEntries(group.models.map((m) => [m.id, m]));
    expect(byId['gemini-3.6-flash'].costPer1MTokens).toBe(2.25);
    expect(byId['gemini-3.1-flash-lite'].costPer1MTokens).toBe(0.875);
    expect(byId['gemini-3.1-flash-lite-preview']).toBeUndefined();
  });

  it('reprices gemini-3.8-flash to the official rate', () => {
    const group = MODELS_BY_PROVIDER.google;
    const byId = Object.fromEntries(group.models.map((m) => [m.id, m]));
    expect(byId['gemini-3.8-flash'].costPer1MTokens).toBe(2.25);
  });

  it('prices every live DashScope model with no $0 placeholder', () => {
    const group = MODELS_BY_PROVIDER.dashscope;
    expect(group).toBeDefined();
    for (const model of group.models) {
      expect(model.costPer1MTokens).not.toBe(0);
    }
  });

  it('registers glm-5.3-flash and glm-5.3-flashx', () => {
    const group = MODELS_BY_PROVIDER.zai;
    expect(group).toBeDefined();
    const byId = Object.fromEntries(group.models.map((m) => [m.id, m]));
    expect(byId['glm-5.3-flash'].costPer1MTokens).toBe(0.325);
    expect(byId['glm-5.3-flashx'].costPer1MTokens).toBe(0.81);
  });
});

describe('December 2026 models (PAN-8044)', () => {
  it.each([
    ['google', 'gemini-helium', '1M', 4.5, 'Gemini Helium'],
    ['kimi', 'k3.2-flash', '1M', 0.75, 'Kimi K3.2 Flash'],
    ['zai', 'glm-5.4', '1M', 2.9, 'GLM 5.4'],
    ['minimax', 'MiniMax-M4', '1M', 1.95, 'MiniMax M4'],
    ['minimax', 'MiniMax-M4-Highspeed', '1M', 3.9, 'MiniMax M4 Highspeed'],
    ['dashscope', 'qwen4-max', '1M', 3, 'Qwen4 Max'],
    ['mistral', 'mistral-5-flash', '1M', 0.405, 'Mistral 5 Flash'],
    ['mistral', 'mistral-5-nano', '1M', 0.2025, 'Mistral 5 Nano'],
    ['meta', 'muse-ember-1.1', '1M', 0.21, 'Muse Ember 1.1'],
    ['xai', 'grok-4.6', '500K', 4, 'Grok 4.6'],
    ['xai', 'grok-4.5', '500K', 4, 'Grok 4.5'],
    ['groq', 'qwen/qwen3.8-27b', '131K', 2.4, 'Qwen3.8 27B'],
    ['cerebras', 'qwen-3.8-27b', '131K', 1.24, 'Qwen 3.8 27B'],
    ['cerebras', 'inkling-2-small', '262K', 0.845, 'Inkling 2 Small'],
  ])('shows %s %s with its %s context, blended price, picture support and name', (provider, id, context, cost, friendly) => {
    const model = MODELS_BY_PROVIDER[provider].models.find((entry) => entry.id === id)!;
    expect(model.name).toContain(`(${context} context)`);
    expect(model.costPer1MTokens).toBe(cost);
    expect(model.supportsImages).toBe(true);
    expect(modelSupportsImages(id)).toBe(true);
    expect(getFriendlyModelName(id)).toBe(friendly);
  });

  it('offers no Kimi K2 model', () => {
    for (const id of ['kimi-k2.5', 'kimi-k2.6', 'kimi-k2.7-code', 'K2.6-code-preview']) expect(findModelDef(id)).toBeUndefined();
  });

  it('marks the models that end later', () => {
    expect(findModelDef('gemini-3.1-flash-lite')?.name).toContain('ends 2027-05-07');
    expect(findModelDef('k3')?.name).toContain('retiring soon');
    expect(findModelDef('k3[1m]')?.name).toContain('retiring soon');
  });
});

describe('Gemini 4 Carbon, Neon and Hydrogen (PAN-5586)', () => {
  it('lists the three ids first, with their prices', () => {
    const group = MODELS_BY_PROVIDER.google;
    expect(group.models.slice(0, 3).map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen']);
    const byId = Object.fromEntries(group.models.map((m) => [m.id, m]));
    expect(byId['gemini-4-neon'].costPer1MTokens).toBe(9);
    expect(byId['gemini-4-carbon'].costPer1MTokens).toBe(12);
    expect(byId['gemini-4-hydrogen'].costPer1MTokens).toBe(4.5);
  });

  it('gives each new id a friendly name', () => {
    expect(getFriendlyModelName('google/gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(getFriendlyModelName('google/gemini-4-carbon')).toBe('Gemini 4 Carbon');
    expect(getFriendlyModelName('google/gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
  });
});
