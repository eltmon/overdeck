/**
 * PAN-7110 WI-11: visible multi-select (FR-8).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, type Conversation } from '../ConversationList';
import { rowByName } from './threadRowFixture';
import threadStyles from '../styles/conversation-thread.module.css';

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
    id, name, tmuxSession: `conv-${name}`, status: 'ended', cwd: '/tmp/project', issueId: null,
    createdAt: `2026-10-19T00:0${id}:00Z`, endedAt: null, lastAttachedAt: null, sessionAlive: false,
    title: `Conversation ${name}`, ...extra,
  } as Conversation;
}

const rows = () => [
  conv(1, 'alpha'),
  conv(2, 'alpha-next', { parentConversationId: 1 }),
  conv(3, 'beta'),
  conv(4, 'gamma'),
];

function renderList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows());
  client.setQueryData(['registered-projects'], []);
  render(
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} />
    </QueryClientProvider>,
  );
}

const checkboxes = () => screen.queryAllByRole('checkbox', { name: /^Select / });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('ConversationList select mode (PAN-7110 WI-11)', () => {
  it('shows a checkbox on every visible root while a selection exists, and none on nested rows', () => {
    renderList();
    expect(checkboxes()).toHaveLength(0);
    fireEvent.click(rowByName('beta'), { ctrlKey: true });
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(checkboxes().map((box) => box.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['Select Conversation alpha', 'Select Conversation beta', 'Select Conversation gamma']));
    expect(checkboxes()).toHaveLength(3);
    expect(within(rowByName('alpha-next')).queryByRole('checkbox', { name: /^Select / })).toBeNull();
    expect(within(rowByName('beta')).getByRole('checkbox', { name: 'Select Conversation beta' })).toHaveAttribute('aria-checked', 'true');
  });

  it('moves every row, nested ones too, while a selection exists, so a thread keeps one edge', () => {
    renderList();
    const tree = screen.getByRole('tree', { name: 'Conversations' });
    expect(tree).not.toHaveClass(threadStyles.pickingList);
    fireEvent.click(rowByName('beta'), { ctrlKey: true });
    expect(tree).toHaveClass(threadStyles.pickingList);
    fireEvent.keyDown(rowByName('beta'), { key: 'Escape' });
    expect(tree).not.toHaveClass(threadStyles.pickingList);
  });

  it('the checkbox toggles its row', () => {
    renderList();
    fireEvent.click(rowByName('beta'), { ctrlKey: true });
    fireEvent.click(within(rowByName('gamma')).getByRole('checkbox', { name: 'Select Conversation gamma' }));
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    expect(rowByName('gamma')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(within(rowByName('gamma')).getByRole('checkbox', { name: 'Select Conversation gamma' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('Select in a root menu selects that row and the bulk bar says "1 selected"', () => {
    renderList();
    fireEvent.click(within(rowByName('gamma')).getByRole('button', { name: 'More actions for Conversation gamma' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }));
    expect(rowByName('gamma')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('a nested row has no Select item', () => {
    renderList();
    fireEvent.click(within(rowByName('alpha-next')).getByRole('button', { name: 'More actions for Conversation alpha-next' }));
    expect(screen.queryByRole('menuitem', { name: 'Select' })).toBeNull();
  });

  it('Escape closes the bulk bar and every checkbox goes away', () => {
    renderList();
    fireEvent.click(rowByName('beta'), { ctrlKey: true });
    expect(checkboxes()).toHaveLength(3);
    fireEvent.keyDown(rowByName('beta'), { key: 'Escape' });
    expect(screen.queryByText(/\d+ selected/)).toBeNull();
    expect(checkboxes()).toHaveLength(0);
  });
});
