/**
 * PAN-6143 (WI-2, D-5) — useLoopStart: planned issues start work, others
 * start auto planning through the start-planning event stream.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';

import { DialogProvider } from '../../../components/DialogProvider';
import type { Issue } from '../../../types';
import type { SimpleIssueDerivation } from '../../simple/derive';
import { useLoopStart } from '../useLoopStart';

vi.mock('../../wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({
    'Content-Type': 'application/json',
    'x-overdeck-csrf-token': 'test-csrf',
  })),
}));

vi.mock('../../refresh-dashboard-state', () => ({
  refreshDashboardState: vi.fn(async () => {}),
}));

vi.mock('sonner', () => {
  const fn = Object.assign(vi.fn(), { error: vi.fn() });
  return { toast: fn };
});

vi.mock('../../../components/DialogProvider', async () => {
  const actual = await vi.importActual<typeof import('../../../components/DialogProvider')>('../../../components/DialogProvider');
  return { ...actual, useAlert: () => vi.fn(async () => {}) };
});

function createWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, createElement(DialogProvider, null, children));
  };
}

function deriv(issue: Partial<Issue> = {}, pipelineState: SimpleIssueDerivation['pipelineState'] = 'generic'): SimpleIssueDerivation {
  return {
    issue: { id: 'PAN-1', identifier: 'PAN-1', title: 'Do it', status: 'Todo', priority: 3, labels: [], url: '', createdAt: '', updatedAt: '', ...issue } as Issue,
    pipelineState,
    agents: [],
  } as unknown as SimpleIssueDerivation;
}

function sseResponse(...events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('useLoopStart (D-5)', () => {
  it('starts work on a planned issue through /api/agents', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
    const { result } = renderHook(() => useLoopStart(), { wrapper: createWrapper() });

    act(() => result.current.start(deriv({ hasPlan: true })));

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Starting work on PAN-1.'));
    expect(fetch).toHaveBeenCalledWith('/api/agents', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ issueId: 'PAN-1' }),
    }));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('start-planning'))).toBe(false);
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
  });

  it('starts work when the pipeline state is planning_done_awaiting_work', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
    const { result } = renderHook(() => useLoopStart(), { wrapper: createWrapper() });

    act(() => result.current.start(deriv({}, 'planning_done_awaiting_work')));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/agents', expect.anything()));
  });

  it('starts auto planning on an unplanned issue and toasts once planning starts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(
      { type: 'started', issue: { identifier: 'PAN-1' }, workspace: { path: '/w' }, sessionName: 'planning-pan-1' },
      { type: 'complete', sessionName: 'planning-pan-1' },
    )));
    const { result } = renderHook(() => useLoopStart(), { wrapper: createWrapper() });

    act(() => result.current.start(deriv()));
    expect(result.current.pendingIssueId).toBe('PAN-1');

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Planning PAN-1; work starts by itself when the plan is done.'));
    expect(fetch).toHaveBeenCalledWith('/api/issues/PAN-1/start-planning', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ auto: true, autoStart: true }),
      headers: expect.objectContaining({ 'x-overdeck-csrf-token': 'test-csrf' }),
    }));
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows a stream error event as an error toast', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse({ type: 'error', error: 'boom' })));
    const { result } = renderHook(() => useLoopStart(), { wrapper: createWrapper() });

    act(() => result.current.start(deriv()));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('boom'));
    await waitFor(() => expect(result.current.pendingIssueId).toBeNull());
  });

  it('shows the error of a non-OK JSON response as an error toast', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'No workspace xBRIEF' }, { status: 422 })));
    const { result } = renderHook(() => useLoopStart(), { wrapper: createWrapper() });

    act(() => result.current.start(deriv()));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No workspace xBRIEF'));
  });
});
