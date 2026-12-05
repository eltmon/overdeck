/** PAN-6057 WI-14: Switch model and Hand off open the handoff dialog. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import type { Conversation } from '../../CommandDeck/ConversationList';

const settings = vi.hoisted(() => ({ fallbackModel: null as string | null }));
vi.mock('../../plan-usage/useUsageSettings', () => ({ useUsageSettings: () => ({ fallbackModel: settings.fallbackModel }) }));
vi.mock('../../shared/ModelPicker', () => ({
  useAvailableModels: () => ({
    groups: [{ provider: 'anthropic', label: 'Anthropic', models: [
      { id: 'claude-opus-5-5', label: 'Opus', provider: 'anthropic' },
      { id: 'claude-sonnet-5-5', label: 'Sonnet', provider: 'anthropic' },
    ] }],
  }),
}));

const { UsageLimitActions, UsageLimitConversationContext, switchModelTarget } = await import('../UsageLimitActions');

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const conversation = { name: 'spark', model: 'claude-opus-5-5', harness: 'claude-code' } as unknown as Conversation;

function entry(overrides: Partial<UsageLimitHoldEntry> = {}): UsageLimitHoldEntry {
  return {
    id: 'spark', kind: 'conversation', session: 'conv-spark', label: 'Spark', issueId: null, role: null, resumeMode: 'auto',
    window: 'session', headline: 'Claude usage limit reached', resetsAt: '2026-12-05T14:00:00.000Z', resetsAtText: null,
    resetSource: 'snapshot', since: '2026-12-05T11:00:00.000Z', state: 'blocked', detection: 'transcript', provider: 'claude',
    ...overrides,
  };
}

function renderActions(e: UsageLimitHoldEntry, conv: Conversation | null = conversation) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <UsageLimitConversationContext.Provider value={conv}>
        <UsageLimitActions entry={e} nowMs={NOW} />
      </UsageLimitConversationContext.Provider>
    </QueryClientProvider>,
  );
}

let events: Array<Record<string, unknown>>;
const listener = (event: Event) => void events.push((event as CustomEvent<Record<string, unknown>>).detail);

beforeEach(() => {
  events = [];
  settings.fallbackModel = null;
  window.addEventListener('overdeck:open-fork-modal', listener);
});
afterEach(() => window.removeEventListener('overdeck:open-fork-modal', listener));

describe('usage-limit handoff actions (PAN-6057)', () => {
  it('Hand off opens the handoff dialog for the conversation (limit-card-handoff.ac1)', () => {
    renderActions(entry());
    fireEvent.click(screen.getByRole('button', { name: 'Hand off' }));
    expect(events).toEqual([{ conversation, mode: 'handoff' }]);
  });

  it('Switch model presets the fallback model (limit-card-handoff.ac2)', () => {
    settings.fallbackModel = 'claude-sonnet-5-5';
    renderActions(entry());
    fireEvent.click(screen.getByRole('button', { name: 'Switch model' }));
    expect(events).toEqual([{ conversation, mode: 'handoff', launchModel: 'claude-sonnet-5-5' }]);
  });

  it('shows neither button for an agent entry (limit-card-handoff.ac3)', () => {
    renderActions(entry({ kind: 'agent', id: 'agent-pan-1', session: 'agent-pan-1' }), null);
    expect(screen.queryByRole('button', { name: 'Switch model' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hand off' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy error' })).toBeInTheDocument();
  });

  it('picks the first picker model other than the current one without a usable fallback', () => {
    const groups = [{ provider: 'anthropic', label: 'A', models: [{ id: 'claude-opus-5-5', label: 'O', provider: 'anthropic' }, { id: 'gpt-5.6', label: 'G', provider: 'openai' }] }];
    expect(switchModelTarget({ currentModel: 'claude-opus-5-5', fallbackModel: null, groups, snapshot: null, nowMs: NOW })).toBe('gpt-5.6');
    expect(switchModelTarget({ currentModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-5-5', groups, snapshot: null, nowMs: NOW })).toBe('gpt-5.6');
  });
});
