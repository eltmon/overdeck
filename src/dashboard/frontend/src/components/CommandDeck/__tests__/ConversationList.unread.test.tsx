/** PAN-7135 WI-6, WI-7: marks in the desktop list, in folded sections, and for a conversation in view. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationList, type Conversation } from '../ConversationList';
import { _resetReadReportsForTests, useViewedConversations } from '../../../lib/conversationReadReports';
import { rowByName } from './threadRowFixture';

// The machine list and the shared request feeds stay off the network in these tests.
vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: async () => ({ links: [] }),
  setMachineHidden: async () => ({ status: 200, body: {} }),
}));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingAgentRequestDecisions: () => ({ decisions: [], isFetched: true }),
  useConversationPendingInputRows: () => [],
}));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

function conv(id: number, name: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, name, title: `Conversation ${name}`, tmuxSession: `conv-${name}`, status: 'ended', cwd: '/p', issueId: null,
    createdAt: `2026-10-19T00:0${id}:00Z`, endedAt: null, lastAttachedAt: null, sessionAlive: false, ...extra,
  };
}

function renderList(rows: Conversation[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows);
  client.setQueryData(['registered-projects'], []);
  render(
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} />
    </QueryClientProvider>,
  );
  return client;
}

const markOf = (name: string) => within(rowByName(name)).queryByTestId('unread-mark');
const insideMarkOf = (name: string) => within(rowByName(name)).queryByTestId('unread-inside-mark');

beforeEach(() => { localStorage.clear(); _resetReadReportsForTests(); });

describe('folded groups and sections', () => {
  it('a closed member shows the mark for a hidden successor, and the successor shows its own when it opens', () => {
    renderList([conv(1, 'root'), conv(2, 'next', { parentConversationId: 1, unread: true })]);
    expect(insideMarkOf('root')).toBeNull();
    expect(markOf('next')).not.toBeNull();
    fireEvent.click(rowByName('root').querySelector('[data-testid="conversation-chevron"]')!);
    expect(insideMarkOf('root')).toHaveTextContent('Unread conversation inside');
    expect(markOf('root')).toBeNull();
  });

  it.each([
    ['Snoozed', { snoozedUntil: '2126-01-01T00:00:00Z' }],
    ['Settled', { settledAt: '2026-10-20T00:00:00Z' }],
  ])('the folded %s header shows the mark, the open one does not', (label, state) => {
    renderList([conv(1, 'parked', { ...state, unread: true })]);
    const header = screen.getByRole('button', { name: new RegExp(label) });
    expect(within(header).getByTestId('unread-inside-mark')).toHaveTextContent('Unread conversation inside');
    fireEvent.click(header);
    expect(within(header).queryByTestId('unread-inside-mark')).toBeNull();
    expect(markOf('parked')).not.toBeNull();
  });

  it('a folded section of read conversations shows none', () => {
    renderList([conv(1, 'parked', { settledAt: '2026-10-20T00:00:00Z', unread: false })]);
    expect(screen.queryByTestId('unread-inside-mark')).toBeNull();
  });
});

it('hides the mark of a conversation in view, but not one the operator marked unread', async () => {
  renderList([conv(1, 'open', { unread: true }), conv(2, 'marked', { unread: true, markedUnread: true }), conv(3, 'other', { unread: true })]);
  useViewedConversations.getState().enter('open');
  useViewedConversations.getState().enter('marked');
  await waitFor(() => expect(markOf('open')).toBeNull());
  expect(markOf('marked')).not.toBeNull();
  expect(markOf('other')).not.toBeNull();
});
