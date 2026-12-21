import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { PickupChip } from '../PickupChip';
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
  it('defaults rank, autoPickupBacklog and activeBookMember for a response without them', async () => {
    stubFetch(issueState());
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rank).toBeNull();
    expect(result.current.autoPickupBacklog).toBe(false);
    expect(result.current.activeBookMember).toBe(false);
    expect(result.current.inSequence).toBe(true);
    expect(result.current.facts.planned).toBe(true);
  });

  it('reads rank, autoPickupBacklog and activeBookMember from the response', async () => {
    stubFetch(issueState({ rank: 4, autoPickupBacklog: true, activeBookMember: true }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rank).toBe(4);
    expect(result.current.autoPickupBacklog).toBe(true);
    expect(result.current.activeBookMember).toBe(true);
  });

  it('setGate posts the wire spelling promote and vetoed', async () => {
    const fetchMock = stubFetch(issueState());
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    await act(async () => { await result.current.setGate('promote'); });
    expect(result.current.facts.gate).toBe('promote');
    await act(async () => { await result.current.setGate('vetoed'); });
    expect(result.current.facts.gate).toBe('vetoed');
    expect(result.current.facts.vetoed).toBe(true);

    const gateBodies = fetchMock.mock.calls
      .filter(([input, init]) => String(input) === '/api/backlog/sequence/gate' && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(gateBodies).toEqual([
      { issueId: 'PAN-1', gate: 'promote' },
      { issueId: 'PAN-1', gate: 'vetoed' },
    ]);
  });

  it('toggleLabel updates facts optimistically before the request settles', async () => {
    let settle: (response: Response) => void = () => {};
    stubFetch(issueState(), () => new Promise<Response>((resolve) => { settle = resolve; }));
    const { result } = renderHook(() => usePickupState('PAN-1'), { wrapper });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.facts.ready).toBe(false);

    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.toggleLabel('ready', true); });
    await waitFor(() => expect(result.current.facts.ready).toBe(true));
    expect(result.current.busy).toBe(true);

    await act(async () => { settle(jsonResponse({ success: true })); await pending; });
    expect(result.current.busy).toBe(false);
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

  it('renders a blocked issue as Waiting for its blocker in the header chip', async () => {
    stubFetch(issueState(
      { constraint: { kind: 'blocked-by', blockers: ['PAN-1'] } },
      { ready: true, released: true },
    ));
    function Chip() {
      const pickup = usePickupState('PAN-2');
      return pickup.loaded ? <PickupChip issueId="PAN-2" pickup={pickup} stage="open" /> : null;
    }
    render(<Chip />, { wrapper });
    const chip = await screen.findByTestId('pickup-chip');
    expect(chip.getAttribute('data-status')).toBe('blocked');
    expect(chip.textContent).toContain('Waiting for PAN-1');
    expect(chip.getAttribute('title')).toBe('Not startable yet: PAN-1 must land first.');
  });
});
