/** PAN-7978: one Start for every surface; pending state and errors belong to one issue. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../components/DialogProvider';
import { StartWaitDialogHost } from '../../components/StartWaitDialogHost';
import type { DerivedIssueState, Issue } from '../../types';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import { usePlanDialog } from '../planDialogStore';
import { useResumeRecovery } from '../resumeRecovery';
import { useStartWait } from '../startWaitStore';
import { useDashboardStore } from '../store';
import { useStartIssue } from './useStartIssue';

vi.mock('../wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf' })),
}));
vi.mock('../refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const posts = () => fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);
const stream = (...events: unknown[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
/** The row of PAN-1, as the button finds it at the press. */
const row = (issue: Partial<Issue> = {}) => useDashboardStore.setState({
  issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'Do it', status: 'Todo', labels: [], ...issue }],
} as never);
const derive = (state: Partial<DerivedIssueState>) => act(() => useDashboardStore.setState({
  derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned', ...state } as DerivedIssueState },
}));

function hooks() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><DialogProvider>{children}<StartWaitDialogHost /></DialogProvider></QueryClientProvider>
  );
  return renderHook(() => ({ one: useStartIssue('PAN-1'), two: useStartIssue('PAN-2') }), { wrapper }).result;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (
    url.startsWith('/api/backlog/issue-state') ? Promise.resolve(pickupStateAnswer())
      : init?.method === 'POST' ? fetchMock(url, init)
      // The words in the question.
      : Promise.resolve(Response.json(url.startsWith('/api/session-trees') ? { trees: [] } : []))));
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE } as never);
  usePlanDialog.setState({ planDialogIssue: null });
  row({ hasPlan: true });
  useResumeRecovery.getState().closeRecovery();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('useStartIssue', () => {
  it('starts the work of an issue with a plan, with the headers a write needs', async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1' }]]));
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ 'x-overdeck-csrf-token': 'test-csrf' });
    await waitFor(() => expect(result.current.one.pending).toBe(false));
    expect(result.current.one.problem).toBeNull();
  });

  it('starts the work of a planned issue whose plan is on its branch only, never a new plan (PAN-8011)', async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const result = hooks();
    act(() => row({ hasPlan: false }));
    derive({ state: 'planned' });
    expect(result.current.one.needsPlan).toBe(false);
    act(() => result.current.one.start());
    await waitFor(() => expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1' }]]));
  });

  it('asks how to plan an issue without a plan, and sends nothing (PAN-8025)', () => {
    const result = hooks();
    expect(result.current.one.needsPlan).toBe(false);
    act(() => row());
    expect(result.current.one.needsPlan).toBe(true);
    act(() => result.current.one.start());
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(posts()).toEqual([]);
  });

  it('is pending from the press, also while it asks about the wait; Cancel ends that (PAN-8032)', async () => {
    let read: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (
      url.startsWith('/api/backlog/issue-state') ? new Promise<Response>((resolve) => { read = resolve; })
        : init?.method === 'POST' ? fetchMock(url, init) : Promise.resolve(Response.json(url.startsWith('/api/session-trees') ? { trees: [] } : []))));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.pending).toBe(true));
    expect(result.current.two.pending).toBe(false);
    await act(async () => {
      read(pickupStateAnswer({ constraint: { kind: 'blocked-by', blockers: ['PAN-2'] } }));
    });
    await waitFor(() => expect(useStartWait.getState().question?.issueId).toBe('PAN-1'));
    expect(result.current.one.pending).toBe(true);
    act(() => useStartWait.getState().answer('cancel'));
    await waitFor(() => expect(result.current.one.pending).toBe(false));
    expect(posts()).toEqual([]);
  });

  it.each([['Cancel', 0], ['Start anyway', 1]] as const)('asks once for a parked issue: %s', async (answer, sent) => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const result = hooks();
    act(() => row({ hasPlan: true, labels: ['parked'] }));
    act(() => result.current.one.start());
    fireEvent.click(await screen.findByRole('button', { name: answer }));
    await waitFor(() => expect(screen.queryByRole('button', { name: answer })).toBeNull());
    await waitFor(() => expect(posts()).toHaveLength(sent));
    // The label stays: nothing else is written.
    expect(posts().every(([url]) => url === '/api/agents')).toBe(true);
  });

  it('gives the sentence, the next step and the raw text of a refusal, and forgets it at the next start', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Workspace creation failed: git' }, { status: 500 }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.problem).toEqual({
      text: 'Overdeck could not prepare the code.', todo: "Start again. If it fails again, read the report on the issue's page.", raw: 'Workspace creation failed: git',
    }));
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.pending).toBe(true));
    expect(result.current.one.problem).toBeNull();
  });

  it('says that Overdeck did not answer when the request fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.problem).toMatchObject({ text: 'Overdeck did not answer.', raw: null }));
  });

  it('asks how to plan when the server found no plan', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'No workspace xBRIEF found' }, { status: 422 }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.problem?.text).toBe('There is no plan yet.'));
    expect(result.current.one.needsPlan).toBe(true);
    await waitFor(() => expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1'));
  });

  it('keeps the next step that the server gave, also when its record of the failure arrives', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'The book is on hold.', hint: 'Release the book first.' }, { status: 409 }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.problem?.todo).toBe('Release the book first.'));
    derive({ start: { phase: 'failed', step: 'work', at: new Date(Date.now() + 1000).toISOString(), reason: 'The book is on hold.' } });
    expect(result.current.one.problem?.todo).toBe('Release the book first.');
    derive({ start: { phase: 'failed', step: 'work', at: new Date(Date.now() + 1000).toISOString(), reason: 'Overdeck restarted during the start.' } });
    expect(result.current.one.problem?.text).toBe('Overdeck restarted during the start.');
  });

  it.each([['Cancel', 1], ['Start anyway', 2]] as const)('shows the warnings of the server: %s', async (answer, sent) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ requiresAcknowledgement: true, guardrails: { warnings: [{ message: 'Little memory is free' }] } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    const result = hooks();
    act(() => result.current.one.start());
    expect(await screen.findByText(/Little memory is free/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: answer }));
    await waitFor(() => expect(result.current.one.pending).toBe(false));
    expect(posts()).toHaveLength(sent);
    if (sent === 2) expect(posts()[1]).toEqual(['/api/agents', { issueId: 'PAN-1', guardrailAcknowledged: true }]);
    expect(result.current.one.problem).toBeNull();
  });

  it('hands a session that can go on to the dialog that exists for it', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'x', lifecycle: { agentId: 'agent-pan-1', canResumeSession: true } }, { status: 409 }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(useResumeRecovery.getState().request).toMatchObject({ kind: 'resumable', agentId: 'agent-pan-1' }));
    await waitFor(() => expect(result.current.one.pending).toBe(false));
    expect(result.current.one.problem).toBeNull();
  });

  it('a start that already runs is no failure', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'Agent agent-pan-1 is already starting or running.', code: 'AGENT_START_IN_FLIGHT' }, { status: 409 }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() => expect(result.current.one.pending).toBe(false));
    expect(result.current.one.problem).toBeNull();
  });

  it('keeps two issues apart', async () => {
    let refuse: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { refuse = resolve; }));
    const result = hooks();
    act(() => result.current.one.start());
    await waitFor(() => expect(result.current.one.pending).toBe(true));
    expect(result.current.two.pending).toBe(false);
    await act(async () => { refuse(Response.json({ error: 'boom' }, { status: 500 })); });
    await waitFor(() => expect(result.current.one.problem).not.toBeNull());
    expect(result.current.two.problem).toBeNull();
  });

  it('shows what the server recorded: a start of another tab, its failure, and work that never started', () => {
    const result = hooks();
    derive({ start: { phase: 'preparing', step: 'work', at: '2026-12-29T12:00:00.000Z' } });
    expect(result.current.one).toMatchObject({ pending: true, problem: null });
    derive({ start: { phase: 'failed', step: 'work', at: '2026-12-29T12:00:00.000Z', reason: 'Overdeck restarted during the start.' } });
    expect(result.current.one).toMatchObject({ pending: false, problem: { text: 'Overdeck restarted during the start.', todo: 'Start again.' } });
    derive({ workStart: { status: 'not-started', at: '2026-12-29T12:00:00.000Z', error: 'spawn refused' } });
    expect(result.current.one.problem).toMatchObject({ text: 'spawn refused', raw: 'spawn refused' });
    expect(result.current.two).toMatchObject({ pending: false, problem: null });
  });
});
