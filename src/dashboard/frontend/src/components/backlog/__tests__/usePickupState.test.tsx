import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { parseIssueStateResponse, usePickupState } from '../usePickupState';

// PAN-6327 WI-3: the pickup query and its mutations in one hook.

function issueState(extra: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) {
  return {
    issueId: 'PAN-1',
    state: {
      ready: false, planned: true, parked: false, vetoed: false, blocksMain: false,
      inPipeline: false, released: false, objection: false, gate: 'auto',
      ...flags,
    },
    gate: 'auto',
    planning: null,
    inSequence: true,
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(body: unknown, post?: () => Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return post ? post() : jsonResponse({ success: true });
    if (String(input).startsWith('/api/backlog/issue-state')) return jsonResponse(body);
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('usePickupState', () => {
  it('defaults autoPickupBacklog and activeBookMember for a response without them', async () => {
    stubFetch(issueState());
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.autoPickupBacklog).toBe(false);
    expect(result.current.activeBookMember).toBe(false);
    expect(result.current.inSequence).toBe(true);
    expect(result.current.facts.planned).toBe(true);
  });

  it('reads autoPickupBacklog and activeBookMember from the response', async () => {
    stubFetch(issueState({ autoPickupBacklog: true, activeBookMember: true }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.autoPickupBacklog).toBe(true);
    expect(result.current.activeBookMember).toBe(true);
  });

  it('write is busy until the new settings are read, so that a button does not offer the old one again', async () => {
    let settle: (response: Response) => void = () => {};
    const body = issueState();
    const fetchMock = stubFetch(body, () => new Promise<Response>((resolve) => { settle = resolve; }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.write({ released: true }); });
    await waitFor(() => expect(result.current.busy).toBe(true));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1));
    body.state.released = true;
    await act(async () => { settle(jsonResponse({ status: 'ok' })); await pending; });
    expect(result.current.busy).toBe(false);
    expect(result.current.facts.released).toBe(true);
  });
});

describe('usePickupState constraint (PAN-6395)', () => {
  it('exposes the constraint the server sends', async () => {
    stubFetch(issueState({ constraint: { kind: 'blocked-by', blockers: ['PAN-1'] } }));
    const { result } = renderHook(() => usePickupState('PAN-2'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.constraint).toEqual({ kind: 'blocked-by', blockers: ['PAN-1'] });
  });

  it('exposes null when an older server sends no constraint', async () => {
    stubFetch(issueState());
    const { result } = renderHook(() => usePickupState('PAN-2'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.constraint).toBeNull();
  });
});

it('reads constraintUnread, and takes an answer without it as checked (PAN-8078)', () => {
  expect(parseIssueStateResponse(issueState({ constraintUnread: true }))?.constraintUnread).toBe(true);
  expect(parseIssueStateResponse(issueState())?.constraintUnread).toBe(false);
});

describe('usePickupState: a read that takes too long (PAN-8078)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('fails after 5 seconds and aborts the request, also when only the body hangs', async () => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Response(new ReadableStream());
    }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(result.current.answered).toBe(false);
    expect(signal?.aborted).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current).toMatchObject({ answered: true, loaded: false });
    expect(signal?.aborted).toBe(true);
  });

  it('counts an answer after 4 seconds, and leaves no timer behind', async () => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>((resolve) => { setTimeout(() => resolve(jsonResponse(issueState())), 4_000); });
    }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(4_100));
    expect(result.current.loaded).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(result.current).toMatchObject({ loaded: true, error: null });
    expect(signal?.aborted).toBe(false);
  });
});

describe('usePickupState: answered (PAN-8089)', () => {
  afterEach(() => vi.useRealTimers());

  it('is false until the server has answered', async () => {
    stubFetch(issueState());
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    expect(result.current.answered).toBe(false);
    await waitFor(() => expect(result.current.answered).toBe(true));
  });

  it('stays true after a failed read, also while it is tried again', async () => {
    vi.useFakeTimers();
    let settle: (response: Response) => void = () => {};
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      reads += 1;
      return reads === 1 ? jsonResponse({}, 500) : new Promise<Response>((resolve) => { settle = resolve; });
    }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.answered).toBe(true);
    expect(result.current.loaded).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads).toBe(2);
    // The query is pending again, without data and without an error.
    expect(result.current.answered).toBe(true);
    await act(async () => { settle(jsonResponse(issueState())); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.loaded).toBe(true);
  });
});
