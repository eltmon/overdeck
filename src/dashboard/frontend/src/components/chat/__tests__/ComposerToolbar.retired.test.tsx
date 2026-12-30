/** PAN-8044: a started conversation on a model that a provider switched off says so in its composer. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { ComposerToolbar, type ComposerToolbarProps } from '../ComposerToolbar';

vi.mock('../ModelPicker', () => ({ ModelPicker: () => null, MODEL_EFFORT_SUPPORT: {} }));
vi.mock('../antigravityCredentialChip', () => ({ AntigravityModelPicker: () => null }));
vi.mock('../EffortPicker', () => ({ EffortPicker: () => null }));
vi.mock('../ContextWindowMeter', () => ({ ContextWindowMeter: () => null }));
vi.mock('../../plan-usage/LimitsReadout', () => ({ LimitsReadout: () => null }));

const posts: Array<{ url: string; body: unknown }> = [];

function show(model: string, extra: Partial<ComposerToolbarProps> = {}) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const conversation = { name: 'conv-1', tmuxSession: 'conv-1', sessionAlive: true, claudeSessionId: 's-1', model } as unknown as Conversation;
  const props = {
    conversation, native: false, isDisabled: false, canEditModelBeforeStart: false, model, harness: 'claude-code',
    onModelChange: vi.fn(), onComboChange: vi.fn(), onHarnessChange: vi.fn(), contextWindowUsage: null,
    effort: { effort: 'high', chip: null, pending: false, title: '', onChange: vi.fn(), liveChangeEnabled: true },
    showDeliverySelector: false, deliverAs: 'auto', setDeliverAs: vi.fn(), steerKind: 'none', scheduleSupported: false,
    piConversation: false, compactPending: false, onCompact: vi.fn(), onAttach: vi.fn(), isVoiceWidgetOpen: false,
    setIsVoiceWidgetOpen: vi.fn(), voiceState: { isListening: false, error: null }, sendDisabled: false, onSend: vi.fn(), ...extra,
  } as unknown as ComposerToolbarProps;
  render(<QueryClientProvider client={client}><ComposerToolbar {...props} /></QueryClientProvider>);
  return invalidate;
}

beforeEach(() => {
  posts.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({});
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('ComposerToolbar on a retired model (PAN-8044)', () => {
  it('says what runs, and its button stores the successor', async () => {
    const invalidate = show('grok-build-0.1');
    expect(screen.getByTestId('retired-model-notice')).toHaveTextContent(/is no longer offered by xAI since 2026-11-19\. It runs on Grok 4\.7/);
    fireEvent.click(screen.getByRole('button', { name: 'Use Grok 4.7' }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] }));
    expect(posts).toEqual([{ url: '/api/conversations/conv-1/switch-model', body: { model: 'grok-4.7' } }]);
  });

  it('gives an agent the sentence without a button', () => {
    show('grok-build-0.1', { agentId: 'agent-pan-1' });
    expect(screen.getByTestId('retired-model-notice')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
  });

  it.each(['claude-opus-5-6', 'gpt-5.5'])('says nothing for %s, which launches as written', (model) => {
    show(model);
    expect(screen.queryByTestId('retired-model-notice')).toBeNull();
  });
});
