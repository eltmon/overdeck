/** PAN-7177: the nine needs-you feeds are pushed, and no question is hidden when a push is lost. */
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { useNeedsYouPush } from '../../lib/needsYouPush';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../lib/queryClientOptions';
import { useDashboardStore } from '../../lib/store';
import { useDecisions } from '../../lib/useDecisions';
import { setTabHidden } from '../../test-utils/tabVisibility';
import { NeedsYouSync } from '../NeedsYouSync';

const COMBINED = '/api/needs-you/feeds';
const OWN_ROUTES: Record<string, unknown> = {
  '/api/conversations/pending-input': [],
  '/api/agent-requests': { requests: [] },
  '/api/mcp-oauth/approvals': { approvals: [] },
  '/api/connectors/access-requests': { requests: [] },
  '/api/connectors/notices': { notices: [] },
  '/api/budgets/holds': { holds: [] },
  '/api/usage-limit-hold': { entries: [], run: null, autoResumeEnabled: false },
  '/api/backend-restart-recovery': { conversations: [], agents: [], idle: [], run: null, notListed: [], pressure: null },
  '/api/fleet/needs-you': { machines: [], unreachable: [] },
};
const SECRET = { id: 'req-1', kind: 'secret', agentId: 'agent-1', agentKind: 'agent', label: 'Agent one', name: 'KEY', prompt: '', createdAt: '2026-12-23T00:00:00Z', expiresAt: '2026-12-24T00:00:00Z' };

let supported = true;
let requests: unknown[] = [];
let ownRequests: unknown[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input).split('?')[0]!;
  if (path === COMBINED) {
    if (!supported) return new Response('{}', { status: 404 });
    return Response.json({
      revision: 1,
      feeds: {
        pendingInput: [], agentRequests: { requests }, mcpSignIns: { approvals: [] }, connectorRequests: { requests: [] }, connectorNotices: { notices: [] },
        budgetHolds: { holds: [] }, usageLimitHold: OWN_ROUTES['/api/usage-limit-hold'], backendRestart: OWN_ROUTES['/api/backend-restart-recovery'], fleet: { machines: [], unreachable: [] },
      },
    });
  }
  if (path === '/api/agent-requests') return Response.json({ requests: ownRequests });
  if (path === '/api/anywhere/status') return Response.json({ viewer: { kind: 'root-session' } });
  return path in OWN_ROUTES ? Response.json(OWN_ROUTES[path]) : new Response('{}', { status: 404 });
});

let shown: string[] = [];
function Page() {
  shown = useDecisions().map((decision) => decision.id);
  return null;
}

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = () => fetchMock.mock.calls.map(([url]) => String(url));
const toCombined = () => sent().filter((url) => url.startsWith(COMBINED));
const toOwnRoutes = () => sent().filter((url) => url in OWN_ROUTES);
const changed = (revision: number) => act(() => { useDashboardStore.setState({ needsYouRevision: revision }); });

async function open(live = true) {
  useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: live });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><NeedsYouSync /><Page /></QueryClientProvider>);
  await wait(100);
  fetchMock.mockClear();
}

describe('NeedsYouSync (PAN-7177)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    supported = true;
    requests = [];
    ownRequests = [];
    useDashboardStore.setState({ needsYouRevision: null });
  });
  afterEach(() => {
    cleanup();
    setTabHidden(false);
    useConnectionState.setState({ streamLive: false });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends one safety read a minute, where the nine feeds sent 108', async () => {
    await open();
    await wait(60_000);
    expect(toCombined()).toEqual([COMBINED]);
    expect(toOwnRoutes()).toEqual([]);
  });

  it('shows a new request as soon as the server says that something changed', async () => {
    await open();
    requests = [SECRET];
    changed(7);
    await wait(100);
    expect(toCombined()).toEqual([`${COMBINED}?revision=7`]);
    expect(shown).toContain('req-1');
  });

  it('hears of a change in a hidden tab, and sends no safety reads there', async () => {
    await open();
    act(() => setTabHidden(true));
    await wait(300_000);
    expect([...toCombined(), ...toOwnRoutes()]).toEqual([]);
    requests = [SECRET];
    changed(8);
    await wait(100);
    expect(shown).toContain('req-1');
  });

  it('finds a request within 60 s when the event was lost', async () => {
    await open();
    requests = [SECRET];
    await wait(60_100);
    expect(shown).toContain('req-1');
  });

  it('polls every feed itself while the stream is down, and reads once when it is back', async () => {
    await open();
    act(() => useConnectionState.setState({ streamLive: false }));
    ownRequests = [SECRET];
    await wait(5_100);
    expect(new Set(toOwnRoutes())).toEqual(new Set(Object.keys(OWN_ROUTES)));
    expect(shown).toContain('req-1');

    fetchMock.mockClear();
    act(() => useConnectionState.setState({ streamLive: true }));
    await wait(100);
    expect(toCombined()).toHaveLength(1);
    expect(shown).not.toContain('req-1');
  });

  it('polls as before against an older server that lacks the route', async () => {
    supported = false;
    await open();
    expect(useNeedsYouPush.getState().pushed).toBe(false);
    await wait(60_000);
    expect(toOwnRoutes()).toHaveLength(9 * 12);
  });
});
