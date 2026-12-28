/** PAN-7135 WI-8: Mark as unread and Mark as read in the row menu, drawn in the whole list to show that the mark follows the click. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationList, type Conversation } from '../ConversationList';
import { rowByName } from './threadRowFixture';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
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
}

const markOf = (name: string) => within(rowByName(name)).queryByTestId('unread-mark');

/** Answers read-state posts with `answer`; every other request gets an empty list. */
function stubPosts(answer: () => Response) {
  const posts: Array<{ url: string; action: unknown; answers?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response('[]');
    posts.push({ url: input, ...(JSON.parse(String(init.body)) as { action: unknown; answers?: unknown }) });
    return answer();
  }));
  return posts;
}

function openMenu(name: string) {
  fireEvent.click(within(rowByName(name)).getByRole('button', { name: `More actions for Conversation ${name}` }));
  return screen.getByRole('menu', { name: `Actions for Conversation ${name}` });
}
const itemsOf = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((item) => item.textContent).filter((text) => /^Mark as/.test(text ?? ''));

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('the row menu', () => {
  it('Mark as unread posts unread and shows the mark at once; Mark as read is its opposite', async () => {
    let unread = true;
    const posts = stubPosts(() => Response.json({ unread, markedUnread: unread }));
    renderList([conv(1, 'a', { unread: false })]);
    const menu = openMenu('a');
    expect(itemsOf(menu)).toEqual(['Mark as unread']);
    fireEvent.click(within(menu).getByText('Mark as unread'));
    await waitFor(() => expect(markOf('a')).not.toBeNull());
    expect(posts).toEqual([{ url: '/api/conversations/a/read-state', action: 'unread' }]);

    unread = false;
    const second = openMenu('a');
    expect(itemsOf(second)).toEqual(['Mark as read']);
    fireEvent.click(within(second).getByText('Mark as read'));
    await waitFor(() => expect(markOf('a')).toBeNull());
    expect(posts.at(-1)).toEqual({ url: '/api/conversations/a/read-state', action: 'read', answers: 'all' });
  });

  it('offers Mark as read for a read conversation with new answers, and clears their count (PAN-7670)', async () => {
    const posts = stubPosts(() => Response.json({ unread: false, markedUnread: false }));
    renderList([conv(1, 'a', { unread: false, newAnswerCount: 2 })]);
    expect(within(rowByName('a')).getByText('2 new answers')).toBeInTheDocument();
    const menu = openMenu('a');
    expect(itemsOf(menu)).toEqual(['Mark as read', 'Mark as unread']);
    fireEvent.click(within(menu).getByText('Mark as read'));
    await waitFor(() => expect(within(rowByName('a')).queryByText('2 new answers')).toBeNull());
    expect(posts).toEqual([{ url: '/api/conversations/a/read-state', action: 'read', answers: 'all' }]);
  });

  it('stands directly before Add to favorites, also on a nested successor', () => {
    renderList([conv(1, 'root'), conv(2, 'next', { parentConversationId: 1 })]);
    const labels = within(openMenu('next')).getAllByRole('menuitem').map((item) => item.textContent);
    expect(labels[labels.indexOf('Mark as unread') + 1]).toBe('Add to favorites');
  });

  it.each([
    ['a lane', { parentConversationId: 1, laneKey: 'ui', laneRole: 'builder', gauntletRun: 'r' }],
    ['a vault copy', { origin: 'vault', vaultOwnerLabel: 'Desk' }],
    ['a linked row', { origin: 'linked', machineLabel: 'Desk', machineState: 'online' }],
  ] as const)('is absent on %s', (_name, extra) => {
    stubPosts(() => Response.json({})); // The vault row's own menu item reads its sync status.
    renderList([conv(1, 'root', { pendingInputCount: 0 }), conv(2, 'x', extra as Partial<Conversation>)]);
    if ('laneKey' in extra) fireEvent.click(screen.getByRole('button', { name: /^Show 1 lane/ }));
    expect(itemsOf(openMenu('x'))).toEqual([]);
  });

  it('a failed post shows its error and reads the list again', async () => {
    stubPosts(() => Response.json({ error: 'Database is busy' }, { status: 500 }));
    renderList([conv(1, 'a')]);
    fireEvent.click(within(openMenu('a')).getByText('Mark as unread'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Database is busy', { duration: 6000 }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/conversations', expect.anything()));
  });
});
