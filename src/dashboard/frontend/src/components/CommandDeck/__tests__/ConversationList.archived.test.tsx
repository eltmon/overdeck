/**
 * PAN-7110 WI-8: archived children behind one closed line (FR-7, NFR-3, D-7).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, type Conversation } from '../ConversationList';
import { queryRowByName, rowByName } from './threadRowFixture';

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

const archivedRows = [conv(8, 'old-try', { title: 'First try' }), conv(9, 'wrong-branch', { title: 'Wrong branch' })];
let archivedReads: string[] = [];
let failNext = 0;

beforeEach(() => {
  localStorage.clear();
  archivedReads = [];
  failNext = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/archived-children')) {
      archivedReads.push(url);
      if (failNext > 0) { failNext -= 1; return new Response('{}', { status: 500 }); }
      return new Response(JSON.stringify({ conversations: archivedRows }), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function renderList(rows: Conversation[], onOpenArchived = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows);
  client.setQueryData(['registered-projects'], []);
  render(
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} onOpenArchived={onOpenArchived} />
    </QueryClientProvider>,
  );
  return { onOpenArchived };
}

const line = () => document.querySelector<HTMLElement>('[data-row-kind="archive-line"]');

describe('ConversationList archived children (PAN-7110 WI-8)', () => {
  it('draws one closed line and sends no request while it is closed', async () => {
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    expect(line()).toHaveTextContent('2 archived conversations');
    expect(line()).toHaveAttribute('aria-expanded', 'false');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(archivedReads).toEqual([]);
  });

  it('says "1 archived conversation" for one child', () => {
    renderList([conv(1, 'parent', { archivedChildCount: 1 })]);
    expect(line()).toHaveTextContent('1 archived conversation');
  });

  it('opens with one request, and each archived row shows the archive icon in place of the status mark', async () => {
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    fireEvent.click(line()!);
    await waitFor(() => expect(rowByName('old-try')).toBeInTheDocument());
    expect(archivedReads).toEqual(['/api/conversations/parent/archived-children']);
    for (const name of ['old-try', 'wrong-branch']) {
      const row = rowByName(name);
      expect(row).toHaveAttribute('data-row-kind', 'archived');
      expect(row.querySelector('[data-testid="archived-mark"]')).not.toBeNull();
      expect(row).toHaveTextContent('Archived');
      expect(row).toHaveAccessibleName(/, Archived$/);
      expect(row.querySelector('[data-status-kind]')).toBeNull();
      expect(row.querySelector('[data-testid="conversation-actions"]')).toBeNull();
      expect(row).not.toHaveAttribute('draggable');
    }
    expect(line()).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows a loading row while the read is in flight', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => (String(input).includes('/archived-children')
      ? new Promise<Response>(() => {})
      : Promise.resolve(new Response('[]', { status: 200 })))));
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    fireEvent.click(line()!);
    expect(await screen.findByText('Loading archived conversations…')).toBeInTheDocument();
  });

  it('says it could not load, and Retry reads again', async () => {
    failNext = 1;
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    fireEvent.click(line()!);
    expect(await screen.findByText(/Couldn’t load archived conversations\./)).toBeInTheDocument();
    expect(archivedReads).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rowByName('old-try')).toBeInTheDocument());
    expect(archivedReads).toHaveLength(2);
  });

  it('opens an archived row through onOpenArchived', async () => {
    const { onOpenArchived } = renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    fireEvent.click(line()!);
    await waitFor(() => expect(rowByName('wrong-branch')).toBeInTheDocument());
    fireEvent.click(rowByName('wrong-branch'));
    expect(onOpenArchived).toHaveBeenCalledWith(expect.objectContaining({ name: 'wrong-branch', id: 9 }));
  });

  it('closes again after a remount, and a remount sends no request', async () => {
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    fireEvent.click(line()!);
    await waitFor(() => expect(rowByName('old-try')).toBeInTheDocument());
    document.body.innerHTML = '';
    archivedReads = [];
    renderList([conv(1, 'parent', { archivedChildCount: 2 })]);
    expect(line()).toHaveAttribute('aria-expanded', 'false');
    expect(queryRowByName('old-try')).toBeNull();
    expect(archivedReads).toEqual([]);
  });

  it('draws no archived line on the Favorites tab', () => {
    renderList([conv(1, 'parent', { archivedChildCount: 2, isFavorited: true })]);
    expect(line()).not.toBeNull();
    fireEvent.click(screen.getByText('Favorites'));
    expect(rowByName('parent')).toBeInTheDocument();
    expect(line()).toBeNull();
  });
});
