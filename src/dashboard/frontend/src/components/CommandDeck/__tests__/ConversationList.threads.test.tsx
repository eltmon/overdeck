/**
 * PAN-7110 WI-7: the desktop list drawn as threads (FR-1 to FR-4, FR-8).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, GROUPS_COLLAPSED_STORAGE_KEY, type Conversation } from '../ConversationList';
import threadStyles from '../styles/conversation-thread.module.css';
import { queryRowByName, rowByName } from './threadRowFixture';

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
    id,
    name,
    tmuxSession: `conv-${name}`,
    status: 'ended',
    cwd: '/tmp/project',
    issueId: null,
    createdAt: `2026-10-19T00:0${id}:00Z`,
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    title: `Conversation ${name}`,
    ...extra,
  } as Conversation;
}

function renderList(rows: Conversation[], onSelect = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows);
  client.setQueryData(['registered-projects'], []);
  const view = render(
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={onSelect} />
    </QueryClientProvider>,
  );
  return { client, onSelect, ...view };
}

const chain = () => [
  conv(1, 'root'),
  conv(2, 'second', { parentConversationId: 1 }),
  conv(3, 'third', { parentConversationId: 2 }),
  conv(4, 'fourth', { parentConversationId: 3 }),
];

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('ConversationList threads (PAN-7110 WI-7)', () => {
  it('draws a chain of three successors at one left edge on one spine, with one Latest', () => {
    renderList(chain());
    const rows = ['root', 'second', 'third', 'fourth'].map(rowByName);
    expect(rows.map((row) => row.getAttribute('data-row-kind'))).toEqual(['member', 'member', 'member', 'member']);
    expect(rows.map((row) => row.style.getPropertyValue('--indent'))).toEqual(['0', '0', '0', '0']);
    expect(rows.map((row) => [row.classList.contains(threadStyles.lineUp), row.classList.contains(threadStyles.lineDown)])).toEqual([
      [false, true], [true, true], [true, true], [true, false],
    ]);
    expect(screen.getAllByText('Latest')).toHaveLength(1);
    expect(rowByName('fourth')).toHaveTextContent('Latest');
    expect(screen.getByRole('tree', { name: 'Conversations' })).toHaveAttribute('aria-multiselectable', 'true');
    expect(rows.map((row) => row.getAttribute('aria-level'))).toEqual(['1', '2', '2', '2']);
  });

  it('moves the bar end to the new last lane when a lane arrives', async () => {
    const launcher = conv(1, 'launcher', { pendingInputCount: 0 });
    const lane = (id: number) => conv(id, `lane-${id}`, { parentConversationId: 1, laneKey: `k${id}`, laneRole: 'builder', gauntletRun: 'run' });
    const { client } = renderList([launcher, lane(2), lane(3)]);
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 lanes of Conversation launcher' }));
    expect(rowByName('lane-3')).toHaveClass(threadStyles.barEnd);
    expect(rowByName('lane-2')).not.toHaveClass(threadStyles.barEnd);

    await act(async () => {
      client.setQueryData<Conversation[]>(['conversations'], (prev) => [...(prev ?? []), lane(4)]);
    });
    await vi.waitFor(() => expect(rowByName('lane-4')).toHaveClass(threadStyles.barEnd));
    expect(rowByName('lane-3')).not.toHaveClass(threadStyles.barEnd);
  });

  it('closing a member hides its lanes and later members, summarizes them, and survives a remount', () => {
    const rows = [...chain(), conv(5, 'lane-of-third', { parentConversationId: 3, laneKey: 'k5', laneRole: 'builder', gauntletRun: 'run' })];
    const first = renderList(rows);
    fireEvent.click(rowByName('third').querySelector('[data-testid="conversation-chevron"]')!);
    expect(queryRowByName('lane-of-third')).toBeNull();
    expect(queryRowByName('fourth')).toBeNull();
    const summary = screen.getByRole('button', { name: 'Show 1 successor · 1 lane of Conversation third' });
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(JSON.parse(localStorage.getItem(GROUPS_COLLAPSED_STORAGE_KEY) ?? '[]')).toEqual(['third']);

    first.unmount();
    renderList(rows);
    expect(rowByName('third')).toHaveAttribute('aria-expanded', 'false');
    expect(queryRowByName('fourth')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 successor · 1 lane of Conversation third' }));
    expect(rowByName('fourth')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide 1 lane of Conversation third' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens a focused row with Enter or Space, and ignores the key on an inner control', () => {
    const { onSelect } = renderList([conv(1, 'solo'), conv(2, 'other')]);
    const row = rowByName('solo');
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onSelect).toHaveBeenLastCalledWith('solo');
    fireEvent.keyDown(rowByName('other'), { key: ' ' });
    expect(onSelect).toHaveBeenLastCalledWith('other');
    onSelect.mockClear();
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions for Conversation solo' }), { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('draws a side branch beside the member it came from', () => {
    renderList([
      conv(1, 'source'),
      conv(2, 'side', { parentConversationId: 1 }),
      conv(3, 'main', { parentConversationId: 1, sessionAlive: true, status: 'active' }),
    ]);
    expect(rowByName('side').getAttribute('data-row-kind')).toBe('branch');
    expect(rowByName('side')).toHaveTextContent('Side branch');
    expect(rowByName('main').getAttribute('data-row-kind')).toBe('member');
    expect(rowByName('main')).toHaveTextContent('Latest');
  });
});
