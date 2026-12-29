/** PAN-8025: the Needs-you row of an issue without a plan asks how to plan, and sends one request after the choice. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FeedIssueRow } from '@overdeck/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePlanDialog } from '../../../lib/planDialogStore';
import { useDashboardStore } from '../../../lib/store';
import { DialogProvider } from '../../DialogProvider';
import { PlanDialogHost } from '../../PlanDialogHost';
import { StartAgentButton } from '../StartAgentButton';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../../XTerminal', () => ({ XTerminal: () => null }));

const row = { kind: 'issue', key: 'issue:PAN-1', issueId: 'PAN-1', projectKey: 'overdeck', needsYou: true, stage: 'needs-you', alertId: 'flywheel-startable:PAN-1' } as unknown as FeedIssueRow;
const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));

beforeEach(() => {
  usePlanDialog.setState({ planDialogIssue: null });
  useDashboardStore.setState({
    agentsById: {}, backendPanesById: {}, derivedIssueStateByIssueId: {},
    issuesRaw: [{ id: '1', identifier: 'PAN-1', title: 'Do it', labels: [], hasPlan: false, status: 'Todo', state: 'todo', project: { id: 'p1' } }],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  fetchMock.mockReset().mockImplementation(async (_input, init) => (init?.method === 'POST'
    ? new Response(`data: ${JSON.stringify({ type: 'complete', success: true })}\n\n`)
    : Response.json({})));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it('opens the plan window without a request, and the choice there sends one start-planning request', async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider><StartAgentButton row={row} /><PlanDialogHost /></DialogProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Plan and start…' }));
  const choice = await screen.findByRole('button', { name: 'Plan it, then build it by itself' }, { timeout: 5_000 });
  expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
  expect(posts()).toEqual([]);
  fireEvent.click(choice);
  await waitFor(() => expect(posts()).toEqual(['/api/issues/PAN-1/start-planning']));
});
