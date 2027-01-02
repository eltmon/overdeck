/** PAN-7431 WI-5: the one-shot model selects run on Claude Code, so Gemini shows but cannot be picked. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

describe('one-shot rows on a retired model (PAN-8044)', () => {
  it('each row keeps the stored model selected, says so, and offers its successor', () => {
    const onSettingsChange = vi.fn();
    const formData = {
      conversations: { compaction_model: 'grok-build-0.1', title_model: 'kimi-k2.6', handoff_author_model: 'gemini-4-argon' },
    } as unknown as SettingsConfig;
    render(<ConversationSettingsSection formData={formData} onSettingsChange={onSettingsChange} openRouterFavoriteModels={[]}>{null}</ConversationSettingsSection>);

    const selects = screen.getAllByRole<HTMLSelectElement>('combobox').filter((select) => select.options.length > 5);
    expect(selects.map((select) => select.value)).toEqual(['grok-build-0.1', 'kimi-k2.6', 'gemini-4-argon']);
    for (const select of selects) expect(select.selectedOptions[0]?.text).toMatch(/ \(no longer offered\)$/);
    expect(screen.getAllByTestId('retired-model-notice')).toHaveLength(3);
    expect(onSettingsChange).not.toHaveBeenCalled();

    for (const button of screen.getAllByRole('button', { name: /^Use / })) fireEvent.click(button);
    expect(onSettingsChange.mock.calls.map(([next]) => next.conversations)).toEqual([
      { ...formData.conversations, compaction_model: 'grok-4.7' },
      { ...formData.conversations, title_model: 'k3.1-pro' },
      { ...formData.conversations, handoff_author_model: 'gemini-4-carbon' },
    ]);
  });
});

describe('a model that needs beta access (PAN-8565)', () => {
  const select = () => <select aria-label="Model" defaultValue="claude-haiku-5-5"><ClaudeCodeModelOptions openRouterFavoriteModels={[]} /></select>;
  const grok5 = () => [...screen.getByLabelText<HTMLSelectElement>('Model').options].find((option) => option.value === 'grok-5-beta')!;

  it('says so in its option', () => {
    render(select());
    expect(grok5().text).toBe('xAI (Grok) — Grok 5 (beta) — Needs beta access from xAI');
    expect(grok5().disabled).toBe(false);
  });

  it('is shown as not available when the key does not list it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ unavailable: { 'grok-5-beta': 'Not available for this xAI key.' } }))));
    render(<QueryClientProvider client={new QueryClient()}>{select()}</QueryClientProvider>);

    await waitFor(() => expect(grok5().disabled).toBe(true));
    expect(grok5().text).toBe('xAI (Grok) — Grok 5 (beta) — not available for this key. Needs beta access from xAI');
    vi.unstubAllGlobals();
  });
});
