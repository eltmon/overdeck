/** PAN-7177: the nine needs-you feeds are pushed, and no question is hidden when a push is lost. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { type IssueStateGaps, useNeedsYouPush } from '../../lib/needsYouPush';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../lib/queryClientOptions';
import { useDashboardStore } from '../../lib/store';
import { useDecisions } from '../../lib/useDecisions';
import { setTabHidden } from '../../test-utils/tabVisibility';
import { MobileNeedsYou } from '../mobile/MobileNeedsYou';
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
  '/api/questions': { questions: [], endedIds: [] },
};
const SECRET = { id: 'req-1', kind: 'secret', agentId: 'agent-1', agentKind: 'agent', label: 'Agent one', name: 'KEY', prompt: '', createdAt: '2026-12-23T00:00:00Z', expiresAt: '2026-12-24T00:00:00Z' };

const QUESTION = {
  name: 'conv-a', title: 'Ship the phone shell', harness: 'claude-code', pendingInputKinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: '2026-12-23T00:00:00Z', questions: [{ question: 'Ship it now?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
};

let supported = true;
let unanswered: string[] = [];
let answerRevision = 1;
let issueStateGaps: IssueStateGaps | undefined;
/** Set to hold the next combined answer back until it is called. */
let release: (() => void) | null = null;
let holdNext = false;
let questions: unknown[] = [];
let requests: unknown[] = [];
/** PAN-7201: a question an agent asked without stopping. */
let asked: unknown[] = [];
let ownRequests: unknown[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input).split('?')[0]!;
  if (path === COMBINED) {
    if (!supported) return new Response('{}', { status: 404 });
    const body = {
      revision: answerRevision,
      unanswered,
      issueStateGaps,
      feeds: {
        pendingInput: questions, agentRequests: { requests }, questions: { questions: asked, endedIds: [] }, mcpSignIns: { approvals: [] }, connectorRequests: { requests: [] }, connectorNotices: { notices: [] },
        budgetHolds: { holds: [] }, usageLimitHold: OWN_ROUTES['/api/usage-limit-hold'], backendRestart: OWN_ROUTES['/api/backend-restart-recovery'], fleet: { machines: [], unreachable: [] },
      },
    };
    if (holdNext) {
      holdNext = false;
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return Response.json(body);
  }
  if (path === '/api/conversations/pending-input') return Response.json(questions);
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

async function open(live = true, page = <Page />) {
  useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: live });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><NeedsYouSync />{page}</QueryClientProvider>);
  await wait(100);
  fetchMock.mockClear();
}

describe('NeedsYouSync (PAN-7177)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    supported = true;
    unanswered = [];
    answerRevision = 1;
    holdNext = false;
    requests = [];
    asked = [];
    questions = [];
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

  it('keeps which projects are not known yet, until an answer without them (PAN-7255)', async () => {
    issueStateGaps = { waiting: [{ key: 'overdeck', name: 'Overdeck' }], failed: [{ key: 'b', name: 'B' }] };
    await open();
    expect(useNeedsYouPush.getState().gaps).toEqual({ waiting: [{ key: 'overdeck', name: 'Overdeck' }], failed: [{ key: 'b', name: 'B' }], old: [], unreadable: [] });
    issueStateGaps = undefined;
    answerRevision = 9;
    await changed(9);
    await wait(100);
    expect(useNeedsYouPush.getState().gaps).toEqual({ waiting: [], failed: [], old: [], unreadable: [] });
  });

  it('sends one safety read a minute, where the feeds sent 12 each', async () => {
    await open();
    await wait(60_000);
    expect(toCombined()).toEqual([`${COMBINED}?list=1`]);
    expect(toOwnRoutes()).toEqual([]);
  });

  it('shows a new request as soon as the server says that something changed', async () => {
    await open();
    requests = [SECRET];
    changed(7);
    await wait(100);
    expect(toCombined()).toEqual([`${COMBINED}?list=1&revision=7`]);
    expect(shown).toContain('req-1');
  });

  it('shows a question an agent asked without stopping, and drops it when it is answered (PAN-7201)', async () => {
    await open();
    asked = [{ id: 'q-0000000a', askerKind: 'conversation', askerId: 'conv-flywheel', issueId: null, title: 'Which one?', context: '', choices: [], askedAt: '2026-12-24T00:00:00Z', status: 'open' }];
    changed(7);
    await wait(100);
    expect(shown).toContain('q-0000000a');
    asked = [];
    changed(8);
    await wait(100);
    expect(shown).not.toContain('q-0000000a');
    expect(toOwnRoutes()).toEqual([]);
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

  it.each([['the desktop', <Page key="p" />], ['the phone page', <MobileNeedsYou key="m" subjectId={null} />]])(
    'shows a question on %s within 5 s when the socket never opened', async (_page, page) => {
      await open(false, page);
      questions = [QUESTION];
      await wait(5_100);
      expect(toCombined()).toEqual([]);
      if (_page === 'the desktop') expect(shown).toContain('conv-a');
      else expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
    });

  it('shows a question on the phone page when the server says that something changed, and keeps it', async () => {
    await open(true, <MobileNeedsYou subjectId={null} />);
    questions = [QUESTION];
    changed(9);
    await wait(100);
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
    await wait(120_000);
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
  });

  it('reads again when a change is announced while the first read is still under way', async () => {
    holdNext = true;
    await open();
    requests = [SECRET];
    answerRevision = 2;
    changed(2);
    await wait(100);
    expect(shown).not.toContain('req-1');
    release!();
    await wait(100);
    expect(shown).toContain('req-1');
    fetchMock.mockClear();
    await wait(30_000);
    expect(toCombined()).toEqual([]);
  });

  it('polls the feeds itself while the server cannot answer one of them, and stops when it can', async () => {
    unanswered = ['agentRequests'];
    await open();
    ownRequests = [SECRET];
    await wait(5_100);
    expect(shown).toContain('req-1');

    unanswered = [];
    requests = [SECRET];
    answerRevision = 5;
    changed(5);
    await wait(100);
    fetchMock.mockClear();
    await wait(30_000);
    expect(toOwnRoutes()).toEqual([]);
    expect(shown).toContain('req-1');
  });

  it('polls as before against an older server that lacks the route', async () => {
    supported = false;
    await open();
    expect(useNeedsYouPush.getState().pushed).toBe(false);
    await wait(60_000);
    expect(toOwnRoutes()).toHaveLength(Object.keys(OWN_ROUTES).length * 12);
  });
});
