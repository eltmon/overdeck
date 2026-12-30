import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { usePickupState } from '../usePickupState';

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
