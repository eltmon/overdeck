import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenRateSnapshot } from '@overdeck/contracts';

import type { Conversation } from '../../CommandDeck/ConversationList';

const transport = vi.hoisted(() => ({ subscribe: vi.fn(() => () => undefined) }));
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  getTransport: () => transport,
}));

import { useTokenRateStore } from '../../../lib/tokenRate';
import { MobileTokenRate } from '../MobileTokenRate';

const WORKING = [{ name: 'a', tmuxSession: 'conv-a', isWorking: true, harness: 'claude-code' }] as unknown as Conversation[];

function snapshot(output: number): TokenRateSnapshot {
  return {
    lastMinute: '2026-12-24T11:59:00.000Z',
    outputByMinute: Array.from({ length: 30 }, () => output),
    average: { output, input: 0, cacheWrite: 0, cacheRead: 0, requests: 1 },
    sessions: [],
    providers: [],
    costUsdLastHour: 0,
  };
}

/** Answers `/api/environment` with these capabilities, or with an error. */
function stubEnvironment(capabilities: Record<string, boolean> | 'error') {
  const fetchMock = vi.fn(async () => (capabilities === 'error'
    ? new Response('{}', { status: 503 })
    : new Response(JSON.stringify({ capabilities }), { status: 200 })));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderRow(rows: Conversation[] = WORKING) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MobileTokenRate rows={rows} /></QueryClientProvider>);
  return client;
}

describe('MobileTokenRate (PAN-7208)', () => {
  beforeEach(() => {
    localStorage.clear();
    transport.subscribe.mockClear();
    useTokenRateStore.setState({ snapshot: null, stale: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('subscribes and shows the graph and the rate when the machine reports the capability', async () => {
    stubEnvironment({ tokenRate: true });
    renderRow();
    expect(await screen.findByTestId('mobile-token-rate')).toHaveTextContent('Token use unknown');
    expect(transport.subscribe).toHaveBeenCalledTimes(1);

    act(() => useTokenRateStore.setState({ snapshot: snapshot(47_000) }));
    expect(screen.getByTestId('mobile-token-rate')).toHaveTextContent('47k tokens per minute');
    const graph = screen.getByTestId('token-rate-graph');
    expect(graph).toHaveAttribute('width', '96');
    expect(graph).toHaveAttribute('height', '24');
  });

  it('shows zero when Claude Code writes nothing, and unknown for Kimi Code, a linked session or a stale snapshot', async () => {
    stubEnvironment({ tokenRate: true });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (rows: unknown[]) => (
      <QueryClientProvider client={client}><MobileTokenRate rows={rows as Conversation[]} /></QueryClientProvider>
    );
    const idleKimi = { name: 'k', tmuxSession: 'conv-k', isWorking: false, harness: 'kimi-code' };
    const { rerender } = render(ui([...WORKING, idleKimi]));
    const line = await screen.findByTestId('mobile-token-rate');
    act(() => useTokenRateStore.setState({ snapshot: snapshot(0) }));
    expect(line).toHaveTextContent('0 tokens per minute');

    rerender(ui([{ ...idleKimi, isWorking: true }]));
    expect(line).toHaveTextContent('Token use unknown');
    rerender(ui([{ ...WORKING[0], name: '@desk/a' }]));
    expect(line).toHaveTextContent('Token use unknown');

    rerender(ui(WORKING));
    act(() => useTokenRateStore.setState({ snapshot: snapshot(47_000), stale: true }));
    expect(line).toHaveTextContent('Token use unknown');
  });

  it.each([['an older server', { phoneApp: true }], ['a failed request', 'error']] as const)(
    'renders nothing and never subscribes on %s',
    async (_case, capabilities) => {
      const fetchMock = stubEnvironment(capabilities as Record<string, boolean> | 'error');
      const client = renderRow();
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('mobile-token-rate')).toBeNull();
      expect(transport.subscribe).not.toHaveBeenCalled();
    },
  );

  it('renders nothing when the Appearance switch is off', async () => {
    localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ tokenRate: false }));
    stubEnvironment({ tokenRate: true });
    const client = renderRow();
    await waitFor(() => expect(client.getQueryData(['environment-capabilities'])).toEqual({ tokenRate: true }));
    expect(screen.queryByTestId('mobile-token-rate')).toBeNull();
    expect(transport.subscribe).not.toHaveBeenCalled();
  });
});
