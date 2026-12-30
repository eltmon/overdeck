import { describe, expect, it } from 'vitest';
import { hasModelCapability } from '../model-capabilities.js';
import { MODEL_DEPRECATIONS } from '../model-deprecations.js';
import { adoptsSuccessor, chosenModelId, launchModelId, modelRetirement, RETIRED_MODELS, retirementSentence } from '../model-retirements.js';
import { getProviderForModel, PROVIDERS } from '../providers.js';

const TODAY = '2026-12-29';

describe('retired models (PAN-8044)', () => {
  it.each(Object.keys(RETIRED_MODELS))('%s has a live successor of the same provider, one hop away', (id) => {
    const successor = MODEL_DEPRECATIONS[id]!;
    expect(launchModelId(id)).toBe(successor);
    expect(launchModelId(successor)).toBe(successor);
    expect(MODEL_DEPRECATIONS[successor]).toBeUndefined();
    expect(hasModelCapability(successor)).toBe(true);
    expect(getProviderForModel(successor).name).toBe(getProviderForModel(id).name);
  });

  it.each(Object.keys(RETIRED_MODELS))('%s is offered by no provider list', (id) => {
    for (const provider of Object.values(PROVIDERS)) {
      expect(provider.models).not.toContain(id);
      expect(Object.values(provider.tierModels ?? {})).not.toContain(id);
    }
  });

  it('leaves live ids and older deprecations as written', () => {
    expect(launchModelId('claude-opus-5-6')).toBe('claude-opus-5-6');
    expect(MODEL_DEPRECATIONS['gpt-5.5']).toBeDefined();
    expect(launchModelId('gpt-5.5')).toBe('gpt-5.5');
    expect(launchModelId('toString')).toBe('toString');
  });

  it('says who ended the model, since when, and what runs', () => {
    expect(modelRetirement('grok-build-0.1', TODAY)).toEqual({ successor: 'grok-4.7', reason: 'is no longer offered by xAI since 2026-11-19' });
    expect(retirementSentence('grok-build-0.1', TODAY)).toBe('grok-build-0.1 is no longer offered by xAI since 2026-11-19. It runs on grok-4.7.');
  });

  it('speaks of a date ahead as an end that is still to come', () => {
    expect(retirementSentence('codestral-latest', '2026-12-30')).toBe('Mistral ends codestral-latest on 2026-12-31. It runs on mistral-large-latest.');
    expect(retirementSentence('codestral-latest', '2026-12-31')).toBe('codestral-latest is no longer offered by Mistral since 2026-12-31. It runs on mistral-large-latest.');
  });

  it('gives no date when the provider names none', () => {
    expect(retirementSentence('kimi-k2.6', TODAY)).toBe('kimi-k2.6 is no longer offered by Moonshot. It runs on k3.1-pro.');
  });

  it('names Overdeck for a deprecated id without a retirement row', () => {
    expect(modelRetirement('gpt-5.5', TODAY)).toEqual({ successor: MODEL_DEPRECATIONS['gpt-5.5'], reason: 'is no longer offered in Overdeck' });
  });

  it('is silent for a live id', () => {
    expect(modelRetirement('grok-4.7', TODAY)).toBeNull();
    expect(retirementSentence('grok-4.7', TODAY)).toBeNull();
  });

  it('adoptsSuccessor is true only for the successor of a retired id', () => {
    expect(adoptsSuccessor('gemini-4-argon', 'gemini-4-carbon')).toBe(true);
    expect(adoptsSuccessor('gemini-4-argon', 'gemini-4-neon')).toBe(false);
    expect(adoptsSuccessor('gemini-4-argon', 'gemini-4-argon')).toBe(false);
    expect(adoptsSuccessor('grok-4.7', 'grok-4.7')).toBe(false);
    expect(adoptsSuccessor('gpt-5.5', MODEL_DEPRECATIONS['gpt-5.5'])).toBe(false);
    expect(adoptsSuccessor(null, 'grok-4.7')).toBe(false);
  });

  it('chosenModelId keeps a stored id and stores the successor of a newly named one', () => {
    expect(chosenModelId(undefined, 'gemini-4-argon')).toBe('gemini-4-argon');
    expect(chosenModelId('gemini-4-argon', 'gemini-4-argon')).toBe('gemini-4-argon');
    expect(chosenModelId('gemini-4-argon', 'gemini-4-neon')).toBe('gemini-4-carbon');
    expect(chosenModelId('', null)).toBeUndefined();
  });
});
