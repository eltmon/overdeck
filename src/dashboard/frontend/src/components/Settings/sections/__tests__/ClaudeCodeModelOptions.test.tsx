/** PAN-7431 WI-5: the one-shot model selects run on Claude Code, so Gemini shows but cannot be picked. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { SettingsConfig } from '../../types';
import { ClaudeCodeModelOptions } from '../ClaudeCodeModelOptions';
import { ConversationSettingsSection } from '../ConversationSettingsSection';

vi.mock('../AutoSettleIdleRow', () => ({ AutoSettleIdleRow: () => null }));

function expectNoSelectableGemini(select: HTMLSelectElement) {
  const gemini = [...select.options].filter((option) => option.value.startsWith('gemini-'));
  expect(gemini.length).toBeGreaterThan(0);
  for (const option of gemini) {
    expect(option.disabled).toBe(true);
    expect(option.hidden).toBe(true);
  }
  expect([...select.options].some((option) => option.value === 'claude-haiku-5-5' && !option.disabled && !option.hidden)).toBe(true);
}

describe('one-shot model selects', () => {
  it('the compaction, title and handoff-author selects offer no Gemini model and keep a saved one readable', () => {
    const formData = {
      conversations: { compaction_model: 'gemini-3.8-flash', title_model: 'claude-haiku-5-5', handoff_author_model: 'gemini-4-carbon' },
    } as unknown as SettingsConfig;
    render(<ConversationSettingsSection formData={formData} onSettingsChange={vi.fn()} openRouterFavoriteModels={[]}>{null}</ConversationSettingsSection>);

    const selects = screen.getAllByRole<HTMLSelectElement>('combobox').filter((select) => select.options.length > 5);
    expect(selects).toHaveLength(3);
    selects.forEach(expectNoSelectableGemini);
    expect(selects[0]!.selectedOptions[0]?.text).toBe('Google — Gemini 3.8 Flash (1M context)');
    expect(selects[2]!.selectedOptions[0]?.text).toBe('Google — Gemini 4 Carbon (1M context)');
  });

  it('the background AI selects use the same options', () => {
    render(<select aria-label="Model" defaultValue="gemini-4-carbon"><ClaudeCodeModelOptions openRouterFavoriteModels={[]} /></select>);
    const select = screen.getByLabelText<HTMLSelectElement>('Model');
    expectNoSelectableGemini(select);
    expect(select.selectedOptions[0]?.text).toBe('Google — Gemini 4 Carbon (1M context)');
  });
});
