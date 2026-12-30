/** PAN-7177: the needs-you feeds are pushed, and no question is hidden when a push is lost. */
import { countNeedsYou, type NeedsYouListItem } from '@overdeck/contracts';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { NOTHING_SETTLED, settleAgentPendingInput, useAgentPendingInputGate } from '../../lib/agentPendingInputGate';
import { beginFirstAnswers, type IssueStateGaps, needsYouCount, needsYouGapLine, useNeedsYouGaps, useNeedsYouPush } from '../../lib/needsYouPush';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../lib/queryClientOptions';
import { useDashboardStore } from '../../lib/store';
import { useDecisions } from '../../lib/useDecisions';
import { setTabHidden } from '../../test-utils/tabVisibility';
import { MobileNeedsYou } from '../mobile/MobileNeedsYou';
import { FIRST_ANSWERS_MS, NeedsYouSync } from '../NeedsYouSync';

const COMBINED = '/api/needs-you/feeds';
const OWN_ROUTES: Record<string, unknown> = {
  '/api/conversations/pending-input': [],
  '/api/agent-requests': { requests: [] },
  '/api/mcp-oauth/approvals': { approvals: [] },
  '/api/connectors/access-requests': { requests: [] },
  '/api/connectors/notices': { notices: [] },
  '/api/anywhere/chat-places': { places: [] },
  '/api/budgets/holds': { holds: [] },
  '/api/usage-limit-hold': { entries: [], run: null, autoResumeEnabled: false },
  '/api/connection-breaks': { entries: [] },
  '/api/backend-restart-recovery': { conversations: [], agents: [], idle: [], run: null, notListed: [], pressure: null },
  '/api/fleet/needs-you': { machines: [], unreachable: [] },
  '/api/questions': { questions: [], endedIds: [] },
};
/** Sources that the combined read does not carry; without an answer the number is never complete (PAN-7795). */
const EMPTY_STATUS: Record<string, unknown> = {
  '/api/disk-alert': {}, '/api/harness-auto-update': {}, '/api/github/app': {}, '/api/flywheel/status': {}, '/api/activity/feed': { rows: [] },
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
/** PAN-7895: channels and spaces whose people the owner has not looked at. */
let places: unknown[] = [];
/** PAN-7795: the one list, and what a route answers instead of its usual answer. */
let list: NeedsYouListItem[] | undefined;
let instead: Record<string, () => Response | Promise<Response>> = {};
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input).split('?')[0]!;
  if (instead[path]) return instead[path]();
  if (path === COMBINED) {
    if (!supported) return new Response('{}', { status: 404 });
    const body = {
      revision: answerRevision,
      unanswered,
      issueStateGaps,
      ...(list && String(input).includes('list=1') ? { list } : {}),
      feeds: {
        pendingInput: questions, agentRequests: { requests }, questions: { questions: asked, endedIds: [] }, mcpSignIns: { approvals: [] }, connectorRequests: { requests: [] }, connectorNotices: { notices: [] }, chatPlaces: { places },
        budgetHolds: { holds: [] }, usageLimitHold: OWN_ROUTES['/api/usage-limit-hold'], connectionBreaks: OWN_ROUTES['/api/connection-breaks'], backendRestart: OWN_ROUTES['/api/backend-restart-recovery'], fleet: { machines: [], unreachable: [] },
        toApprove: { entries: [], decided: [], othersCanWrite: false, noticeSeen: true },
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
  if (path in EMPTY_STATUS) return Response.json(EMPTY_STATUS[path]);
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
    places = [];
    list = undefined;
    instead = {};
    useDashboardStore.setState({ needsYouRevision: null });
  });
  afterEach(() => {
    cleanup();
    setTabHidden(false);
    useConnectionState.setState({ streamLive: false });
    useNeedsYouPush.setState({ firstAnswers: null, list: null });
    useAgentPendingInputGate.setState({ held: NOTHING_SETTLED });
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

  it('shows a new place, and takes it away when it ended (PAN-7895)', async () => {
    await open();
    places = [{ provider: 'slack', workspaceId: 'T1', place: 'C0WEB', label: '#web', offeredAt: '2026-12-29T00:00:00Z' }];
    answerRevision = 2;
    changed(2);
    await wait(100);
    expect(shown).toEqual(['chat-place:slack:T1:C0WEB']);
    places = [];
    answerRevision = 3;
    changed(3);
    await wait(100);
    expect(shown).toEqual([]);
    expect(toOwnRoutes()).toEqual([]);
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

  describe('the first answers (PAN-7795)', () => {
    /** What a surface showed, one entry per change. */
    let counts: Array<number | string> = [];
    let line: string | null = null;
    let client: QueryClient;
    function Count() {
      const gaps = useNeedsYouGaps();
      const count = needsYouCount(countNeedsYou(useNeedsYouItems()), gaps);
      line = needsYouGapLine(gaps);
      if (counts.at(-1) !== count) counts.push(count);
      return null;
    }
    const start = (live = true) => {
      counts = [];
      beginFirstAnswers();
      useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: live });
      client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
      // EventRouter reads the Activity rows with the snapshot; there is none here.
      if (live) client.setQueryData(['activity-feed'], true);
      render(<QueryClientProvider client={client}><NeedsYouSync /><Count /></QueryClientProvider>);
    };
    /** Answers `body` after `ms`. */
    const late = (body: unknown, ms: number) => () => new Promise<Response>((resolve) => { setTimeout(() => resolve(Response.json(body)), ms); });
    const refused = () => new Response('{}', { status: 500 });
    const items = (count: number) => Array.from({ length: count }, (_, index) => ({ key: `issue:PAN-${index}`, kind: 'issue', title: `PAN-${index}`, ask: 'Look', issueId: `PAN-${index}` })) as NeedsYouListItem[];
    const watching = () => client.getQueryCache().hasListeners();

    beforeEach(() => settleAgentPendingInput());

    it('shows one number, the complete one, when the sources answer one after the other', async () => {
      supported = false;
      questions = [QUESTION];
      ownRequests = [SECRET];
      instead = { '/api/agent-requests': late({ requests: [SECRET] }, 400), '/api/flywheel/status': late({}, 900) };
      start();
      await wait(800);
      expect(counts).toEqual(['–']);
      expect(line).toBe('Still reading what needs you.');
      await wait(200);
      expect(counts).toEqual(['–', 2]);
      expect(line).toBeNull();
    });

    it('never shows the number of its own feeds before the list of the server is in use', async () => {
      questions = [QUESTION];
      list = items(4);
      holdNext = true;
      start();
      await wait(1_000);
      expect(counts).toEqual(['–']);
      release!();
      await wait(100);
      expect(counts).toEqual(['–', 4]);
    });

    it('names a source that is silent for 5 s, and shows the plain number when it answers', async () => {
      supported = false;
      questions = [QUESTION];
      instead = { '/api/flywheel/status': late({}, 7_000) };
      start();
      await wait(FIRST_ANSWERS_MS - 100);
      expect(counts).toEqual(['–']);
      await wait(200);
      expect(counts).toEqual(['–', '1+']);
      expect(line).toBe('Not complete: still reading the Flywheel.');
      await wait(2_000);
      expect(counts).toEqual(['–', '1+', 1]);
    });

    it.each([['three known items', true, '3+'], ['nothing known', false, '–']])('names a source that fails, with %s', async (_what, known, count) => {
      supported = false;
      questions = known ? [1, 2, 3].map((n) => ({ ...QUESTION, name: `conv-${n}`, pendingAskUserQuestion: { ...QUESTION.pendingAskUserQuestion, toolUseId: `tu-${n}` } })) : [];
      instead = { '/api/flywheel/status': refused };
      start();
      await wait(1_000);
      expect(counts.at(-1)).toBe(count);
      expect(counts).not.toContain(0);
      expect(line).toBe('Not complete: could not read the Flywheel.');
    });

    it('shows the plain number of its own sources in a hidden tab', async () => {
      setTabHidden(true);
      questions = [QUESTION];
      list = items(4);
      start();
      await wait(1_000);
      expect(counts).toEqual(['–', 1]);
    });

    it('stays partial while the event stream never comes up', async () => {
      useAgentPendingInputGate.setState({ held: NOTHING_SETTLED });
      questions = [QUESTION];
      start(false);
      await wait(FIRST_ANSWERS_MS - 100);
      expect(counts).toEqual(['–']);
      await wait(1_000);
      expect(counts).toEqual(['–', '1+']);
      expect(line).toBe('Not complete: still reading agents and issues.');
    });

    it('is final: a later failure keeps the last rows, and nothing watches any more', async () => {
      const cleared = vi.spyOn(globalThis, 'clearTimeout');
      const timers = vi.spyOn(globalThis, 'setTimeout');
      supported = false;
      questions = [QUESTION];
      start();
      expect(watching()).toBe(true);
      const timer = timers.mock.results[timers.mock.calls.findIndex(([, ms]) => ms === FIRST_ANSWERS_MS)]!.value;
      await wait(1_000);
      expect(counts).toEqual(['–', 1]);
      expect(watching()).toBe(false);
      expect(cleared).toHaveBeenCalledWith(timer);
      instead = { '/api/conversations/pending-input': refused, '/api/flywheel/status': refused, '/api/agent-requests': refused };
      await wait(60_000);
      expect(counts).toEqual(['–', 1]);
      expect(line).toBeNull();
    });
  });
});
