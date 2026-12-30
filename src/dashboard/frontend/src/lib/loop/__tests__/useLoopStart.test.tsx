/** PAN-6143 (WI-2, D-5), PAN-8025 — useLoopStart: the shared Start, with one row pending at a time. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../components/DialogProvider';
import { usePlanDialog } from '../../planDialogStore';
import { useDashboardStore } from '../../store';
import { useLoopStart } from '../useLoopStart';

vi.mock('../../wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../../refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const bodies = () => fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);

function hook() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><DialogProvider>{children}</DialogProvider></QueryClientProvider>
  );
  return renderHook(() => useLoopStart(), { wrapper }).result;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (
    // No answer to the question what it waits for: it starts.
    url.startsWith('/api/backlog/issue-state') ? Promise.resolve(Response.json({}, { status: 500 })) : fetchMock(url, init)));
  usePlanDialog.setState({ planDialogIssue: null });
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [{ identifier: 'PAN-1', hasPlan: true }, { identifier: 'PAN-2', hasPlan: true }, { identifier: 'PAN-3' }],
  } as never);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('useLoopStart', () => {
  it('keeps the pressed row pending until its start is through, and starts no other meanwhile', async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const result = hook();
    act(() => result.current.start('PAN-1'));
    expect(result.current.pendingIssueId).toBe('PAN-1');
    act(() => result.current.start('PAN-2'));
    await waitFor(() => expect(bodies()).toEqual([['/api/agents', { issueId: 'PAN-1' }]]));
    await act(async () => { answer(Response.json({ success: true })); });
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'boom' }, { status: 500 }));
    act(() => result.current.start('PAN-2'));
    await waitFor(() => expect(bodies()).toHaveLength(2));
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
  });

  it('asks how to plan an issue without a plan; no row is pending', async () => {
    const result = hook();
    act(() => result.current.start('PAN-3'));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-3');
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
