/** PAN-7355: the list reads itself only while a row starts or forks, once the server announces its changes. */
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePageStatusPush } from '../../../lib/pageStatusPush';
import { ConversationList, type Conversation } from '../ConversationList';

vi.mock('../../Settings/anywhere/machinesApi', () => ({ MACHINES_QUERY_KEY: ['anywhere-machines'], loadMachines: async () => ({ links: [] }) }));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingAgentRequestDecisions: () => ({ decisions: [], isFetched: true }),
  useConversationPendingInputRows: () => [],
}));
vi.mock('../../DialogProvider', () => ({ useConfirm: () => vi.fn(), useAlert: () => vi.fn() }));

const LIVE = {
  id: 1, name: 'one', tmuxSession: 'conv-one', status: 'active', cwd: '/tmp/project', issueId: null, createdAt: '2026-10-19T00:01:00Z',
  endedAt: null, lastAttachedAt: null, sessionAlive: true, title: 'One',
} as unknown as Conversation;
let rows: Conversation[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => Response.json(String(input) === '/api/conversations' ? rows : []));

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); usePageStatusPush.setState({ pushed: new Set() }); vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([
  ['nothing is about to change', true, () => ({}), 0],
  ['nothing is about to change, and nothing is pushed', false, () => ({}), 2],
  ['a row starts', true, () => ({ sessionAlive: false, createdAt: new Date().toISOString() }), 20],
  ['a row forks', true, () => ({ forkStatus: 'pending' }), 10],
] as const)('in 20 s, when %s (pushed: %s)', async (_case, pushed, over, reads) => {
  rows = [{ ...LIVE, ...over() } as Conversation];
  usePageStatusPush.setState({ pushed: new Set(pushed ? ['conversations'] : []) });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} onOpenArchived={vi.fn()} />
    </QueryClientProvider>,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  fetchMock.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/conversations')).toHaveLength(reads);
});
