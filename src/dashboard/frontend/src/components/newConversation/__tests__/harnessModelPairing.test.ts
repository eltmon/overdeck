import { describe, expect, it } from 'vitest';

import type { SettingsConfig } from '../../Settings/types';
import { FALLBACK_GROUPS, type HarnessPolicyDecisions, type ModelGroup } from '../../shared/ModelPicker';
import {
  defaultModelForHarness,
  harnessForModelPick,
  modelFitsHarness,
  orderGroupsForHarness,
  type PairingContext,
} from '../harnessModelPairing';

const anthropic: ModelGroup = {
  provider: 'anthropic',
  label: 'Anthropic',
  models: [
    { id: 'claude-fable-5', label: 'Claude Fable 5', provider: 'anthropic' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
  ],
};
const openai: ModelGroup = {
  provider: 'openai',
  label: 'OpenAI',
  models: [
    { id: 'gpt-5.5', label: 'GPT-5.5', provider: 'openai' },
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai' },
  ],
};
const minimax: ModelGroup = {
  provider: 'minimax',
  label: 'MiniMax',
  models: [{ id: 'minimax-m3', label: 'MiniMax M3', provider: 'minimax' }],
};
const kimi: ModelGroup = {
  provider: 'kimi',
  label: 'Kimi',
  models: [{ id: 'kimi-k3', label: 'Kimi K3', provider: 'kimi' }],
};
const opencode: ModelGroup = {
  provider: 'opencode',
  label: 'OpenCode Zen',
  models: [{ id: 'opencode/claude-sonnet-5', label: 'Claude Sonnet 5 — OpenCode Zen', provider: 'opencode', harness: 'opencode' }],
};

const settings = {
  models: {
    provider_default_harnesses: { anthropic: 'claude-code', openai: 'codex', minimax: 'pi', kimi: 'pi', opencode: 'opencode' },
  },
} as unknown as SettingsConfig;

function ctx(overrides: Partial<PairingContext> = {}): PairingContext {
  return { groups: [anthropic, openai, minimax, kimi, opencode], harnessPolicy: {}, settings, ...overrides };
}

describe('modelFitsHarness (PAN-4918 D-2)', () => {
  it('(a) Codex cannot run a Claude model but runs an OpenAI one', () => {
    expect(modelFitsHarness('codex', 'claude-fable-5', ctx())).toBe(false);
    expect(modelFitsHarness('codex', 'gpt-6.3-astra', ctx())).toBe(true);
  });

  it('(b) a harness that serves any provider fits when policy allows', () => {
    expect(modelFitsHarness('claude-code', 'kimi-k3', ctx())).toBe(true);
  });

  it('(c) a policy row that denies the pair makes it not fit', () => {
    const harnessPolicy: HarnessPolicyDecisions = { 'kimi-k3': { 'claude-code': { allowed: false, reason: 'denied' } } };
    expect(modelFitsHarness('claude-code', 'kimi-k3', ctx({ harnessPolicy }))).toBe(false);
  });

  it('(d) a provider routed to Codex in Settings → Providers fits Codex', () => {
    const routed = {
      models: { ...settings.models, provider_harnesses: { minimax: 'codex' } },
    } as unknown as SettingsConfig;
    expect(modelFitsHarness('codex', 'minimax-m3', ctx({ settings: routed }))).toBe(true);
    expect(modelFitsHarness('codex', 'minimax-m3', ctx())).toBe(false);
  });

  it('(i) with only the Anthropic fallback group, an unknown provider fits and a Claude id does not', () => {
    const fallback = ctx({ groups: FALLBACK_GROUPS });
    expect(modelFitsHarness('codex', 'gpt-5.5', fallback)).toBe(true);
    expect(modelFitsHarness('codex', 'claude-opus-5-5', fallback)).toBe(false);
  });
});

describe('defaultModelForHarness (PAN-4918 D-3)', () => {
  it('(e) returns the first OpenAI row for Codex, skipping a row the policy denies', () => {
    expect(defaultModelForHarness('codex', ctx(), 'claude-fable-5')).toBe('gpt-5.5');
    const harnessPolicy: HarnessPolicyDecisions = { 'gpt-5.5': { codex: { allowed: false, reason: 'below the Codex CLI floor' } } };
    expect(defaultModelForHarness('codex', ctx({ harnessPolicy }), 'claude-fable-5')).toBe('gpt-6.3-astra');
  });

  it('returns the preferred model when it fits', () => {
    expect(defaultModelForHarness('codex', ctx(), 'gpt-6.3-astra')).toBe('gpt-6.3-astra');
  });

  it('(f) returns null when no group fits', () => {
    expect(defaultModelForHarness('codex', ctx({ groups: [anthropic] }), 'claude-fable-5')).toBeNull();
  });
});

describe('harnessForModelPick (PAN-4918 D-5)', () => {
  it('(g) follows the row harness, then the provider harness', () => {
    expect(harnessForModelPick('opencode/claude-sonnet-5', opencode.models[0], 'claude-code', ctx())).toBe('opencode');
    expect(harnessForModelPick('claude-opus-5-5', undefined, 'codex', ctx())).toBe('claude-code');
  });

  it('moves to pi for a model of the xAI API picked beside Claude Code (PAN-8570)', () => {
    const row = { id: 'grok-4.7', label: 'Grok 4.7', provider: 'xai', harness: 'pi' as const };
    expect(harnessForModelPick('grok-4.7', row, 'claude-code', ctx())).toBe('pi');
  });

  it('keeps the current harness when the model fits it', () => {
    expect(harnessForModelPick('gpt-5.5', openai.models[0], 'codex', ctx())).toBe('codex');
    expect(harnessForModelPick('kimi-k3', kimi.models[0], 'claude-code', ctx())).toBe('claude-code');
  });

  it('keeps the current harness when the provider harness does not fit either', () => {
    const harnessPolicy: HarnessPolicyDecisions = {
      'claude-opus-5-5': { 'claude-code': { allowed: false, reason: 'denied' }, codex: { allowed: true } },
    };
    expect(harnessForModelPick('claude-opus-5-5', undefined, 'codex', ctx({ harnessPolicy }))).toBe('codex');
  });
});

describe('orderGroupsForHarness (PAN-4918 D-6b)', () => {
  it('(h) puts the harness\'s own provider groups first and keeps the rest in order', () => {
    const input = [opencode, anthropic, openai, minimax];
    expect(orderGroupsForHarness(input, 'codex', settings).map((g) => g.provider)).toEqual(['openai', 'opencode', 'anthropic', 'minimax']);
    expect(orderGroupsForHarness(input, 'claude-code', settings).map((g) => g.provider)).toEqual(['anthropic', 'opencode', 'openai', 'minimax']);
    expect(input.map((g) => g.provider)).toEqual(['opencode', 'anthropic', 'openai', 'minimax']);
  });
});
