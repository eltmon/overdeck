import type { AgentSnapshot } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sendNotes, attachNotes } = vi.hoisted(() => ({
  sendNotes: vi.fn(async () => ({ sent: true as const })),
  attachNotes: vi.fn(async () => ({ sent: true as const })),
}));
vi.mock('../../../../../../lib/noteDelivery', () => ({ sendNotes, attachNotes }));
vi.mock('../../../../../frame/deck/useCreateConversation', () => ({ useCreateConversation: () => ({ create: vi.fn() }) }));

import type { Conversation } from '../../../../../CommandDeck/ConversationList';
import type { NoteSource } from '../../../../../../lib/noteDelivery';
import { useDashboardStore } from '../../../../../../lib/store';
import { NO_ATTACH_TARGET_TITLE, SendToPopover } from '../SendToPopover';

// PAN-6041 (WI-8, SPEC send.popover): the one Send-to popover.

const conversation = (name: string, createdAt: string, overrides: Partial<Conversation> = {}): Conversation => ({
  id: 1,
  name,
  tmuxSession: `conv-${name}`,
  status: 'active',
  cwd: '/repo',
  issueId: 'PAN-1',
  createdAt,
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  ...overrides,
});

const SOURCE: NoteSource = { kind: 'browser', tabId: 't1', noteIds: ['n1', 'n2', 'n3'], includePageDetails: false, pageUrl: 'https://a.test/x' };

function mount(props: Partial<Parameters<typeof SendToPopover>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], [
    conversation('newer', '2026-12-06T11:00:00.000Z', { title: 'Fix checkout', isWorking: true }),
    conversation('older', '2026-12-06T09:00:00.000Z', { title: 'Older chat' }),
  ]);
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <SendToPopover source={SOURCE} owner={{ kind: 'issue', issueId: 'PAN-1' }} deckKey="acme" attachTarget={{ name: 'newer', title: 'Fix checkout' }} anchor={null} onClose={onClose} {...props} />
    </QueryClientProvider>,
  );
  return { onClose };
}

beforeEach(() => {
  vi.clearAllMocks();
  const agent: AgentSnapshot = { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work' };
  useDashboardStore.setState({ agentsById: { [agent.id]: agent } } as never);
});

afterEach(() => {
  cleanup();
  useDashboardStore.setState({ agentsById: {} } as never);
});

describe('SendToPopover (PAN-6041)', () => {
  it('titles the source count and the scope, and lists conversations and agents', () => {
    mount();
    expect(screen.getByText('Send 3 notes to')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Send notes' }).textContent).toContain('Agents working on PAN-1');
    expect(screen.getByText('Fix checkout')).toBeInTheDocument();
    expect(screen.getByText('PAN-1 · work')).toBeInTheDocument();
    expect(screen.getByText('Issue agents')).toBeInTheDocument();
    expect(screen.getByText('New conversation')).toBeInTheDocument();
  });

  it('sends to a clicked conversation and closes', () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByText('Fix checkout'));
    expect(onClose).toHaveBeenCalled();
    expect(sendNotes).toHaveBeenCalledWith(SOURCE, { kind: 'conversation', name: 'newer', title: 'Fix checkout' }, expect.anything());
  });

  it('picks the second row with ArrowDown then Enter, and closes on Escape', () => {
    const { onClose } = mount();
    const dialog = screen.getByRole('dialog', { name: 'Send notes' });
    fireEvent.keyDown(dialog, { key: 'ArrowDown' });
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(sendNotes).toHaveBeenCalledWith(SOURCE, { kind: 'conversation', name: 'older', title: 'Older chat' }, expect.anything());
    onClose.mockClear();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('starts a new conversation linked to the issue', () => {
    mount();
    fireEvent.click(screen.getByText('New conversation'));
    expect(sendNotes).toHaveBeenCalledWith(SOURCE, { kind: 'new-conversation', deckKey: 'acme', issueId: 'PAN-1' }, expect.anything());
  });

  it('attaches to the composer, or explains why it cannot', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Attach to the composer instead' }));
    expect(attachNotes).toHaveBeenCalledWith(SOURCE, { name: 'newer', title: 'Fix checkout' }, expect.anything());
    cleanup();
    mount({ attachTarget: null });
    const link = screen.getByRole('button', { name: 'Attach to the composer instead' });
    expect(link).toBeDisabled();
    expect(link).toHaveAttribute('title', NO_ATTACH_TARGET_TITLE);
  });

  it('shows no Issue agents eyebrow for a floating owner', () => {
    mount({ owner: { kind: 'floating' }, source: { ...SOURCE, noteIds: ['n1'] } });
    expect(screen.getByText('Send 1 note to')).toBeInTheDocument();
    expect(screen.queryByText('Issue agents')).toBeNull();
    expect(screen.queryByText('PAN-1 · work')).toBeNull();
  });
});
