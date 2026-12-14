import { describe, expect, it } from 'vitest';
import { conversationModelLabel } from '../modelLabels';
import { getFriendlyModelName } from '../../../lib/dashboard-utils';

describe('conversationModelLabel (PAN-6564)', () => {
  // Every distinct model id on a live conversation row on 2026-12-14, plus the
  // empty cases.
  it.each([
    ['claude-opus-5-5', 'Opus 5.5'],
    ['gpt-5.6-sol', 'GPT-5.6 Sol'],
    ['gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['kimi-k2.7-code', 'Kimi K2.7'],
    ['k3', 'Kimi K3'],
    ['k3[1m]', 'Kimi K3'],
    ['kimi-code/k3', 'Kimi K3'],
    ['glm-5.2', 'GLM 5.2'],
    ['MiniMax-M3', 'MiniMax M3'],
    ['opencode/claude-opus-5-5', 'Opus 5.5'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'],
    ['glm-5.3', 'GLM 5.3'],
    ['gpt-6-astra', 'GPT-6 Astra'],
    ['gpt-5.6-terra', 'GPT-5.6 Terra'],
    ['claude-haiku-4-5', 'Haiku 4.5'],
    ['gemini-4-neon', 'Gemini 4 Neon'],
    ['pending-work-spawn', 'pending-work-spawn'],
    [null, null],
    [undefined, null],
    ['', null],
  ] as const)('%s → %s', (model, expected) => {
    expect(conversationModelLabel(model)).toBe(expected);
  });
});

describe('getFriendlyModelName Gemini 3.5 names (PAN-6564)', () => {
  it.each([
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ['gemini-3.5-pro', 'Gemini 3.5 Pro'],
    ['gemini-3.5', 'Gemini 3.5'],
    ['gemini-3-flash', 'Gemini 3 Flash'],
    ['gpt-6-astra', 'GPT-6 Astra'],
    ['gpt-6-astra-law', 'GPT-6 Astra for Law'],
  ])('%s → %s', (model, expected) => {
    expect(getFriendlyModelName(model)).toBe(expected);
  });
});
