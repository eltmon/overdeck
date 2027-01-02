import { describe, expect, it } from 'vitest';

import {
  FALLBACK_COMPACTION_MODEL,
  FALLBACK_GROUPS,
  formatCost,
  PI_TOS_BLOCK_REASON,
  canUsePickerHarness,
  getProviderForPickerModel,
  modelGroupsOf,
  type HarnessPolicyDecisions,
  type ModelGroup,
} from './ModelPicker';
import { findModelDef } from '../../Settings/modelCatalog';
import { MODEL_DEPRECATIONS } from '../../../../../../lib/model-deprecations.js';

const groups: ModelGroup[] = [
  {
    provider: 'anthropic',
    label: 'Anthropic',
    models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'anthropic' }],
  },
  {
    provider: 'openai',
    label: 'OpenAI',
    models: [{ id: 'gpt-5.5', label: 'GPT-5.5', provider: 'openai' }],
  },
];

const policyDecisions: HarnessPolicyDecisions = {
  'claude-sonnet-4-6': {
    pi: { allowed: false, reason: PI_TOS_BLOCK_REASON },
    'claude-code': { allowed: true },
  },
  'claude-sonnet-4-6-api-key': {
    pi: { allowed: true },
  },
  'gpt-5.5': {
    pi: { allowed: true },
  },
};

describe('ModelPicker harness policy', () => {
  it('disables Pi for models blocked by the canonical policy response', () => {
    const provider = getProviderForPickerModel('claude-sonnet-4-6', groups);

    expect(provider).toBe('anthropic');
    expect(canUsePickerHarness('pi', 'claude-sonnet-4-6', policyDecisions)).toEqual({
      allowed: false,
      reason: PI_TOS_BLOCK_REASON,
    });
  });

  it('allows Pi when the canonical policy response allows it', () => {
    expect(canUsePickerHarness('pi', 'claude-sonnet-4-6-api-key', policyDecisions)).toEqual({
      allowed: true,
    });
    expect(canUsePickerHarness('pi', 'gpt-5.5', policyDecisions)).toEqual({
      allowed: true,
    });
  });

  it('does not allow a harness missing from a loaded model decision row', () => {
    const decision = canUsePickerHarness('codex', 'claude-sonnet-4-6', policyDecisions);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('No harness-policy decision for codex');
  });

  it('leaves options usable while the model has no decision row yet', () => {
    expect(canUsePickerHarness('codex', 'model-not-in-batch', policyDecisions)).toEqual({ allowed: true });
    expect(canUsePickerHarness('codex', 'claude-sonnet-4-6', undefined)).toEqual({ allowed: true });
  });

  it('keeps Claude Code available for Anthropic subscription auth', () => {
    expect(canUsePickerHarness('claude-code', 'claude-sonnet-4-6', policyDecisions)).toEqual({
      allowed: true,
    });
  });
});


it('distinguishes unavailable pricing from a free model (ac1)', () => {
  expect(formatCost(null)).toBe('Pricing unavailable');
  expect(formatCost(0)).toBe('FREE');
  expect(formatCost(0, 'dashscope')).toBe('See pricing');
});

it('formats a per-1M price through the shared money formatter (ac1)', () => {
  expect(formatCost(0.3)).toBe('$0.30/1M');
  expect(formatCost(24)).toBe('$24.00/1M');
});

it('lists Claude Fable 5.2 first in the offline fallback catalog, before Fable 5.1', () => {
  const anthropic = FALLBACK_GROUPS.find(group => group.provider === 'anthropic');
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-fable-5-2',
    costPer1MTokens: 24,
  }));
  const fable52Index = anthropic!.models.findIndex(m => m.id === 'claude-fable-5-2');
  const fable51Index = anthropic!.models.findIndex(m => m.id === 'claude-fable-5-1');
  expect(fable52Index).toBe(0);
  expect(fable52Index).toBeLessThan(fable51Index);
});

it('includes Claude Opus 5.5 in the offline fallback catalog', () => {
  const anthropic = FALLBACK_GROUPS.find(group => group.provider === 'anthropic');
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-opus-5-5',
    costPer1MTokens: 12,
  }));
});

it('lists Claude Sonnet 5.5 in the offline fallback catalog before Sonnet 5 (PAN-4327)', () => {
  const anthropic = FALLBACK_GROUPS.find(group => group.provider === 'anthropic');
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-sonnet-5-5',
    costPer1MTokens: 6,
  }));
  const sonnet55Index = anthropic!.models.findIndex(m => m.id === 'claude-sonnet-5-5');
  const sonnet5Index = anthropic!.models.findIndex(m => m.id === 'claude-sonnet-5');
  expect(sonnet55Index).toBeGreaterThanOrEqual(0);
  expect(sonnet55Index).toBeLessThan(sonnet5Index);
});

it('lists Claude Opus 5.6 and Sonnet 5.6 in the offline fallback catalog before their 5.5 rows (PAN-7017)', () => {
  const anthropic = FALLBACK_GROUPS.find(group => group.provider === 'anthropic');
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-opus-5-6',
    costPer1MTokens: 12,
  }));
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-sonnet-5-6',
    costPer1MTokens: 6,
  }));
  const opus56Index = anthropic!.models.findIndex(m => m.id === 'claude-opus-5-6');
  const opus55Index = anthropic!.models.findIndex(m => m.id === 'claude-opus-5-5');
  expect(opus56Index).toBeGreaterThanOrEqual(0);
  expect(opus56Index).toBeLessThan(opus55Index);
  const sonnet56Index = anthropic!.models.findIndex(m => m.id === 'claude-sonnet-5-6');
  const sonnet55Index = anthropic!.models.findIndex(m => m.id === 'claude-sonnet-5-5');
  expect(sonnet56Index).toBeGreaterThanOrEqual(0);
  expect(sonnet56Index).toBeLessThan(sonnet55Index);
});

it('lists Claude Haiku 5.5 in the offline fallback catalog before Haiku 4.5', () => {
  const anthropic = FALLBACK_GROUPS.find(group => group.provider === 'anthropic');
  expect(anthropic?.models).toContainEqual(expect.objectContaining({
    id: 'claude-haiku-5-5',
    costPer1MTokens: 0.3,
  }));
  const haiku55Index = anthropic!.models.findIndex(m => m.id === 'claude-haiku-5-5');
  const haiku45Index = anthropic!.models.findIndex(m => m.id === 'claude-haiku-4-5-20251001');
  expect(haiku55Index).toBeGreaterThanOrEqual(0);
  expect(haiku55Index).toBeLessThan(haiku45Index);
});

describe('FALLBACK_COMPACTION_MODEL (PAN-5124)', () => {
  it('falls back to Haiku 5.5 when no compaction model is saved', () => {
    expect(FALLBACK_COMPACTION_MODEL).toBe('claude-haiku-5-5');
  });
});

describe('FALLBACK_GROUPS (PAN-8044)', () => {
  it('lists only models of the page catalog, and none that is deprecated', () => {
    const ids = FALLBACK_GROUPS.flatMap((group) => group.models.map((model) => model.id));
    expect(ids.length).toBeGreaterThan(0);
    // A dated Anthropic id is the same model as its undated catalog entry.
    expect(ids.filter((id) => !findModelDef(id.replace(/-\d{8}$/, '')) && !id.startsWith('kimi-code/'))).toEqual([]);
    expect(ids.filter((id) => Object.hasOwn(MODEL_DEPRECATIONS, id))).toEqual([]);
  });
});

describe('the two Grok groups (PAN-8570)', () => {
  it('names the models of the xAI key apart from Grok Build', () => {
    const row = (id: string, harness: string) => ({ id, name: id, costPer1MTokens: 4, harness });
    const labels = modelGroupsOf(
      { grok: [row('grok/grok-4.7', 'grok')], xai: [row('grok-4.7', 'pi')] },
      { models: [], favorites: [] },
    ).map((group) => group.label);

    expect(labels).toEqual(['Grok Build', 'xAI API (Grok)']);
  });
});
