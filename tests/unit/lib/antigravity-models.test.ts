import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_MODEL_IDS,
  antigravityModelIds,
  isAntigravityModel,
  translateAntigravityModelId,
} from '../../../src/lib/antigravity-models.js';
import { getProviderForModel } from '../../../src/lib/providers.js';

describe('antigravity-models (PAN-5587 D8)', () => {
  it('translates the Overdeck Gemini 3.1 Pro id to the agy value', () => {
    expect(translateAntigravityModelId('gemini-3.1-pro-preview')).toBe('gemini-3.1-pro');
  });

  it('passes ids agy serves under the same name through unchanged', () => {
    expect(translateAntigravityModelId('gemini-4-carbon')).toBe('gemini-4-carbon');
  });

  it('offers no retired id, and answers for its successor (PAN-8044)', () => {
    expect(antigravityModelIds()).not.toContain('gemini-4-argon');
    expect(isAntigravityModel('gemini-4-argon')).toBe(true);
    expect(translateAntigravityModelId('gemini-4-argon')).toBe('gemini-4-carbon');
  });

  it('throws for a Google id agy does not serve, listing the served ids', () => {
    expect(() => translateAntigravityModelId('gemini-3.5-flash-lite')).toThrow(
      `Antigravity does not serve "gemini-3.5-flash-lite". Select one of: ${antigravityModelIds().join(', ')}.`,
    );
    for (const id of antigravityModelIds()) {
      expect(() => translateAntigravityModelId('gemini-3.5-flash-lite')).toThrow(id);
    }
  });

  it('serves the Gemini 4 tier models and Helium under the same names', () => {
    for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium']) {
      expect(isAntigravityModel(id)).toBe(true);
      expect(translateAntigravityModelId(id)).toBe(id);
    }
  });

  it('treats the two Claude ids as Antigravity models (PAN-6468 D5)', () => {
    expect(isAntigravityModel('claude-sonnet-5-5')).toBe(true);
    expect(isAntigravityModel('claude-opus-5-5')).toBe(true);
    expect(translateAntigravityModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(translateAntigravityModelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(isAntigravityModel('claude-haiku-5-5')).toBe(false);
  });

  it('maps only Google ids and the two Claude ids', () => {
    const keys = Object.keys(ANTIGRAVITY_MODEL_IDS);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(['google', 'anthropic']).toContain(getProviderForModel(key).name);
    }
    expect(getProviderForModel('claude-opus-5-5').name).toBe('anthropic');
    expect(getProviderForModel('claude-sonnet-5-5').name).toBe('anthropic');
  });
});
