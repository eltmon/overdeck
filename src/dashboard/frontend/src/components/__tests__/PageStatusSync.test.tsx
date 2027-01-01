/** PAN-7177: the small status answers are pushed, and an older shared answer never undoes what the page knows. */
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Message { revision: number; changed?: string[]; speaking?: boolean }
/** The open `pan.subscribePageStatus` streams: the server checks only while there is one. */
const streams = vi.hoisted(() => new Set<(value: Message) => void>());
vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  getTransport: () => ({ subscribe: (_connect: unknown, listener: (value: Message) => void) => { streams.add(listener); return () => { streams.delete(listener); }; } }),
}));

import { useCodexAuthStatus } from '../../hooks/useCodexAuthStatus';
import { useConversationSearchStatus } from '../../hooks/useConversationSearchStatus';
import { useLinearMcpAuthStatus } from '../../hooks/useLinearMcpAuthStatus';
import { useOverdeckBusy } from '../../hooks/useOverdeckBusy';
import { unavailableSystemHealthSnapshot, useSystemHealth } from '../../hooks/useSystemHealth';
import { bootAnswerQueries } from '../../lib/bootAnswers';
import { useFlywheelRunning } from '../../lib/flywheelApi';
import { useConnectionState } from '../../lib/connectionState';
import { useNeedsYouPush } from '../../lib/needsYouPush';
import { isNotificationsPausedNow, refreshNotificationPause, useNotificationPauseStore, useNotificationPauseSync } from '../../lib/notificationPause';
import { usePageStatusPush } from '../../lib/pageStatusPush';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../lib/queryClientOptions';
import { useDashboardStore } from '../../lib/store';
import { useDecisions } from '../../lib/useDecisions';
import { setTabHidden } from '../../test-utils/tabVisibility';
import { useScheduledMessages } from '../chat/scheduledMessages';
import { DEACON_PAUSE_QUERY_KEY, useDeaconPause } from '../DeaconPauseToggle';
import { useDeckProjectList } from '../frame/ProjectPickerList';
import { useWorkspacesSectionRows } from '../frame/useWorkspacesSectionRows';
import { NeedsYouSync } from '../NeedsYouSync';
import { PageStatusSync } from '../PageStatusSync';
import { useOnlineMachineCount } from '../sidebar/MachinesNavItem';
import { TTS_CONTROL_QUERY_KEY, useTtsControl } from '../tts/ttsControlModel';

const COMBINED = '/api/page-status';
const TTS = { enabled: true, muted: false, volume: 1, mutedIssueCount: 0, speaking: false, daemon: { phase: 'healthy', pid: 7 } };
const OWN: Record<string, unknown> = {
  '/api/deacon/pause': { paused: false },
  '/api/linear-mcp-auth': { status: 'none', authUrl: null, authUrlAgentId: null, authUrlExpiresAt: null, declaredAt: null, blockedAgents: [] },
  '/api/settings/codex-auth': { status: 'valid' },
  '/api/notifications/pause': { paused: false, until: null },
  '/api/tts/control': TTS,
  '/api/workspace-registry': { workspaces: [] },
  '/api/conversations': [],
};
const HEALTH = { ...unavailableSystemHealthSnapshot(), state: 'healthy' };
const NAMES: Record<string, string> = {
  '/api/deacon/pause': 'deaconPause', '/api/linear-mcp-auth': 'linearMcpAuth', '/api/settings/codex-auth': 'codexAuth',
  '/api/notifications/pause': 'notificationPause', '/api/tts/control': 'ttsControl',
};

let shared: Record<string, unknown> = {};
let ages: Record<string, number> = {};
let supported = true;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input).split('?')[0]!;
  if (path === COMBINED) return supported ? Response.json({ revision: 1, feeds: shared, ages, unanswered: [] }) : new Response('{}', { status: 404 });
  if (path === '/api/needs-you/feeds') return Response.json({ revision: 1, feeds: {}, unanswered: [] });
  return path in OWN ? Response.json(OWN[path]) : Response.json([]);
});

let client: QueryClient;
let menuOpen = false;
function Page() {
  useDeaconPause();
  useLinearMcpAuthStatus();
  useCodexAuthStatus();
  useNotificationPauseSync();
  useTtsControl(menuOpen);
  useWorkspacesSectionRows(null);
  useOverdeckBusy();
  return null;
}

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).split('?')[0] === path).length;
const toOwnRoutes = () => Object.keys(OWN).filter((path) => sent(path) > 0);
const changed = (revision: number, names?: string[]) => act(() => { for (const listener of streams) listener(names ? { revision, changed: names } : { revision }); });
/** The server has just read every answer again. */
const readNow = () => { ages = Object.fromEntries([...Object.entries(ages).filter(([name]) => !Object.values(NAMES).includes(name)), ...Object.keys(shared).map((name) => [name, 0]), ['workspaceRegistry', ages.workspaceRegistry ?? 3_600_000], ['conversations', ages.conversations ?? 3_600_000]]); };

async function open(live = true) {
  useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: live });
  client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
  render(<QueryClientProvider client={client}><NeedsYouSync /><PageStatusSync /><Page /></QueryClientProvider>);
  await wait(1_000);
  fetchMock.mockClear();
}

describe('PageStatusSync (PAN-7177)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    supported = true;
    menuOpen = false;
    ages = {};
    shared = Object.fromEntries(Object.entries(NAMES).map(([path, name]) => [name, OWN[path]]));
    readNow();
    useDashboardStore.setState({ needsYouRevision: null });
    useNotificationPauseStore.setState({ status: null });
  });
  afterEach(() => {
    cleanup();
    setTabHidden(false);
    useConnectionState.setState({ streamLive: false });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends one read a minute for all of them', async () => {
    await open();
    await wait(120_000);
    expect(sent(COMBINED)).toBe(2);
    expect(toOwnRoutes()).toEqual([]);
    expect(streams.size).toBe(1);
  });

  it('lets the server rest while the tab is hidden, still obeys a pause there, and reads once when it is shown', async () => {
    await open();
    act(() => setTabHidden(true));
    expect(streams.size).toBe(0);
    OWN['/api/notifications/pause'] = { paused: true, until: null };
    await wait(300_000);
    OWN['/api/notifications/pause'] = { paused: false, until: null };
    expect(toOwnRoutes()).toEqual(['/api/notifications/pause']);
    expect(sent('/api/notifications/pause')).toBeLessThanOrEqual(5);
    expect(sent(COMBINED)).toBe(0);
    expect(isNotificationsPausedNow()).toBe(true);

    fetchMock.mockClear();
    shared = { ...shared, deaconPause: { paused: true } };
    act(() => setTabHidden(false));
    await wait(1_000);
    expect(sent(COMBINED)).toBe(1);
    expect(toOwnRoutes().filter((path) => path !== '/api/notifications/pause')).toEqual([]);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: true });
    expect(streams.size).toBe(1);
  });

  it('shows a change as soon as the server announces it', async () => {
    await open();
    shared = { ...shared, deaconPause: { paused: true }, notificationPause: { paused: true, until: null } };
    await wait(5_000);
    changed(7);
    await wait(100);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: true });
    expect(isNotificationsPausedNow()).toBe(true);
    expect(toOwnRoutes()).toEqual([]);
  });

  it('keeps what the page set or read itself over an older shared answer', async () => {
    await open();
    await wait(5_000);
    client.setQueryData(DEACON_PAUSE_QUERY_KEY, { paused: true });
    OWN['/api/notifications/pause'] = { paused: true, until: null };
    await act(() => refreshNotificationPause());
    OWN['/api/notifications/pause'] = { paused: false, until: null };
    ages = Object.fromEntries(Object.keys(shared).map((name) => [name, 4_000]));
    changed(7);
    await wait(100);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: true });
    expect(isNotificationsPausedNow()).toBe(true);
    readNow();
    await wait(61_000);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: false });
    expect(isNotificationsPausedNow()).toBe(false);
  });

  it('does not replace an answer that the page is just reading itself', async () => {
    await open();
    await wait(5_000);
    let finish: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    act(() => { void client.invalidateQueries({ queryKey: DEACON_PAUSE_QUERY_KEY }); });
    ages.deaconPause = 1_000;
    changed(7);
    await wait(100);
    finish(Response.json({ paused: true }));
    await wait(100);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: true });
  });

  it('polls a blocked Linear sign-in every 5 s itself, although its status is pushed', async () => {
    shared.linearMcpAuth = { ...(OWN['/api/linear-mcp-auth'] as object), status: 'active' };
    OWN['/api/linear-mcp-auth'] = shared.linearMcpAuth;
    await open();
    await wait(30_000);
    OWN['/api/linear-mcp-auth'] = { ...(shared.linearMcpAuth as object), status: 'none' };
    expect(sent('/api/linear-mcp-auth')).toBe(6);
  });

  it('reads the workspace list from its own route, once, when that list changed', async () => {
    await open();
    await wait(60_000);
    expect(sent('/api/workspace-registry')).toBe(0);
    ages.workspaceRegistry = 100;
    changed(7);
    await wait(100);
    expect(sent('/api/workspace-registry')).toBe(1);
    // The next safety read comes 60 s later, and nothing changed in between.
    ages.workspaceRegistry = 60_200;
    await wait(61_000);
    expect(sent('/api/workspace-registry')).toBe(1);
  });

  it('reads only the own route of a large answer that the server names (PAN-7355)', async () => {
    await open();
    await wait(5_000);
    changed(7, ['workspaceRegistry']);
    await wait(100);
    expect(sent('/api/workspace-registry')).toBe(1);
    expect(sent(COMBINED)).toBe(0);
    changed(8, []);
    await wait(100);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(COMBINED))).toEqual([]);
  });

  it.each([
    ['without names', undefined, 0],
    ['with a small answer', ['deaconPause'], 0],
    ['with a name it does not know', ['somethingNew'], 0],
    ['with a small and a large answer', ['workspaceRegistry', 'deaconPause'], 1],
  ])('reads the shared answers for a message %s', async (_case, names, listReads) => {
    await open();
    await wait(5_000);
    changed(7, names);
    await wait(100);
    expect(sent(COMBINED)).toBe(1);
    expect(sent('/api/workspace-registry')).toBe(listReads);
  });

  it('reads the conversation list only when the server names it (PAN-7355)', async () => {
    await open();
    await wait(120_000);
    expect(sent('/api/conversations')).toBe(0);
    changed(7, ['conversations']);
    await wait(100);
    expect(sent('/api/conversations')).toBe(1);
  });

  it.each([
    ['machines', '/api/machines', useOnlineMachineCount],
    ['githubApp', '/api/github/app', useDecisions],
    ['conversationSearch', '/api/settings/conversation-search/status', useConversationSearchStatus],
    ['systemHealth', '/api/system/health', useSystemHealth],
    ['flywheelStatus', '/api/flywheel/status', useFlywheelRunning],
    ['deckProjects', '/api/issues/resource-allocated', useDeckProjectList],
  ] as const)('reads %s only when the server names it (PAN-7355)', async (name, path, useReader) => {
    ages[name] = 3_600_000;
    OWN[path] = name === 'systemHealth' ? HEALTH : name === 'deckProjects' ? [] : {};
    await open();
    const { unmount } = renderHook(() => useReader(), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    await wait(1_000);
    fetchMock.mockClear();
    await wait(120_000);
    expect(sent(path)).toBe(0);
    changed(7, [name]);
    await wait(100);
    delete OWN[path];
    expect(sent(path)).toBe(1);
    unmount();
  });

  it('reads the workspace of an issue whose stack changed, at once and after 35 s, and no other one (PAN-7355)', async () => {
    shared.workspaceStacks = { 'PAN-1': 'healthy', 'PAN-2': 'healthy', 'PAN-3': 'healthy' };
    readNow();
    await open();
    const reads = Object.fromEntries(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map((issueId) => [issueId, vi.fn(async () => ({}))]));
    const stops = Object.entries(reads).map(([issueId, queryFn]) => new QueryObserver(client, { queryKey: ['workspace', issueId], queryFn }).subscribe(() => {}));
    const counts = () => { const now = Object.values(reads).map((read) => read.mock.calls.length); for (const read of Object.values(reads)) read.mockClear(); return now; };
    await wait(1_000);
    // The first answer only says how things stand.
    expect(counts()).toEqual([1, 1, 1, 1]);

    shared.workspaceStacks = { 'PAN-1': 'healthy', 'PAN-2': 'starting', 'PAN-4': 'starting' };
    changed(7, ['workspaceStacks']);
    await wait(1_000);
    expect(counts()).toEqual([0, 1, 1, 1]);
    await wait(33_000);
    expect(counts()).toEqual([0, 0, 0, 0]);
    await wait(2_000);
    expect(counts()).toEqual([0, 1, 1, 1]);
    await wait(120_000);
    expect(counts()).toEqual([0, 0, 0, 0]);
    for (const stop of stops) stop();
  });

  it('gives the stamps of the scheduled messages to the queue on screen (PAN-7355)', async () => {
    shared.scheduledMessages = {};
    readNow();
    OWN['/api/conversations/conv-a/scheduled-messages'] = { supported: true, limit: null, messages: [] };
    const { unmount } = renderHook(() => useScheduledMessages('conv-a', true));
    await open();
    shared.scheduledMessages = { 'conv-a': '1-7' };
    changed(7, ['scheduledMessages']);
    await wait(100);
    delete OWN['/api/conversations/conv-a/scheduled-messages'];
    expect(sent(COMBINED)).toBe(1);
    expect(sent('/api/conversations/conv-a/scheduled-messages')).toBe(1);
    unmount();
  });

  it('sends no request for a named answer that is not pushed to it', async () => {
    delete ages.workspaceRegistry;
    await open();
    expect(usePageStatusPush.getState().pushed.has('workspaceRegistry')).toBe(false);
    changed(7, ['workspaceRegistry']);
    await wait(100);
    expect(sent('/api/workspace-registry')).toBe(0);
    expect(sent(COMBINED)).toBe(0);
  });

  it('reads again each query of a large answer that is older than a change it missed', async () => {
    await open();
    const reads = { old: vi.fn(async () => 'new'), current: vi.fn(async () => 'new') };
    const observers = (['old', 'current'] as const).map((name) => {
      const queryKey = ['workspace-registry', name];
      client.setQueryData(queryKey, 'held', { updatedAt: name === 'old' ? Date.now() - 60_000 : Date.now() + 60_000 });
      return new QueryObserver(client, { queryKey, queryFn: reads[name], staleTime: Infinity }).subscribe(() => {});
    });
    // The safety read finds a change of 30 s ago that no message named.
    ages.workspaceRegistry = 30_000;
    await wait(61_000);
    expect(reads.old).toHaveBeenCalledTimes(1);
    expect(reads.current).not.toHaveBeenCalled();
    for (const unsubscribe of observers) unsubscribe();
  });

  it('polls only the status that the server leaves out, and never the needs-you feeds for it', async () => {
    delete shared.codexAuth;
    readNow();
    await open();
    await wait(61_000);
    expect(toOwnRoutes()).toEqual(['/api/settings/codex-auth']);
    expect(useNeedsYouPush.getState().pushed).toBe(true);
  });

  it('shows the start and end of speech without a request (PAN-7355)', async () => {
    await open();
    await wait(5_000);
    const speaking = () => client.getQueryData<typeof TTS>(TTS_CONTROL_QUERY_KEY)?.speaking;
    for (const [index, value] of [true, false, true, false].entries()) {
      act(() => {
        useDashboardStore.setState({ ttsActivity: [{ id: `said-${index}` }] } as never);
        for (const listener of streams) listener({ revision: 1, changed: [], speaking: value });
      });
      await wait(5_000);
      expect(speaking()).toBe(value);
    }
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/tts') || url.startsWith(COMBINED))).toEqual([]);
  });

  it('shows a mute from another tab, although the end of its speech arrives first (PAN-7355)', async () => {
    shared.ttsControl = { ...TTS, speaking: true };
    await open();
    await wait(5_000);
    // The server read the mute, sent the end of the speech, and names the change; the page reads that answer a second later.
    shared.ttsControl = { ...TTS, muted: true };
    ages.ttsControl = 1_000;
    act(() => { for (const listener of streams) listener({ revision: 1, changed: [], speaking: false }); });
    await wait(1_000);
    changed(7, ['ttsControl']);
    await wait(100);
    expect(client.getQueryData(TTS_CONTROL_QUERY_KEY)).toMatchObject({ muted: true, speaking: false });
  });

  it('polls the sound control while its menu shows live numbers, and not for speech while it is closed', async () => {
    menuOpen = true;
    await open();
    await wait(30_000);
    expect(sent('/api/tts/control')).toBe(3);
    cleanup();
    menuOpen = false;
    shared.ttsControl = { ...TTS, speaking: true };
    OWN['/api/tts/control'] = shared.ttsControl;
    await open();
    await wait(5_000);
    OWN['/api/tts/control'] = TTS;
    expect(sent('/api/tts/control')).toBe(0);
  });

  it('polls the sound control every second during speech while its menu is open or it is not pushed (PAN-7355)', async () => {
    shared.ttsControl = OWN['/api/tts/control'] = { ...TTS, speaking: true };
    menuOpen = true;
    await open();
    await wait(10_000);
    expect(sent('/api/tts/control')).toBeGreaterThanOrEqual(9);
    cleanup();
    menuOpen = false;
    delete shared.ttsControl;
    readNow();
    await open();
    await wait(10_000);
    expect(sent('/api/tts/control')).toBeGreaterThanOrEqual(9);
    OWN['/api/tts/control'] = TTS;
    await wait(2_000);
    fetchMock.mockClear();
    // Not pushed: a new announcement is read at once, and every second for 5 s.
    act(() => useDashboardStore.setState({ ttsActivity: [{ id: 'new' }] } as never));
    await wait(5_000);
    expect(sent('/api/tts/control')).toBeGreaterThanOrEqual(5);
  });

  it.each([['the stream is down', false, true], ['the server is older', true, false]])('polls each route as before when %s', async (_case, live, hasRoute) => {
    supported = hasRoute;
    await open(live);
    expect(usePageStatusPush.getState().pushed.size).toBe(0);
    expect(streams.size).toBe(0);
    await wait(61_000);
    expect(toOwnRoutes()).toEqual(Object.keys(OWN));
  });
});

describe('after the first answers of the page (PAN-8290)', () => {
  const TRACKER = ['tracker-status'] as const;
  const MISSING = { jira: { isConnected: false } };
  const SAVED = { jira: { isConnected: true } };
  type Shared = { revision: number; feeds: Record<string, unknown>; ages: Record<string, number> };
  /** What `?small=1` answers, and what the full read answers `takes` later. */
  let bundle: Shared;
  let full: Shared & { takes: number };
  let fullReadEndedAt = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.setItem('overdeck.session-minted', '1');
    fullReadEndedAt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${COMBINED}?small=1`) return Response.json({ ...bundle, unanswered: [] });
      if (url.split('?')[0] !== COMBINED) return fetchMock(input);
      const { takes, ...body } = full;
      await new Promise((resolve) => setTimeout(resolve, takes));
      fullReadEndedAt = Date.now();
      return Response.json({ ...body, unanswered: [] });
    }));
    useDashboardStore.setState({ needsYouRevision: null });
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
    useConnectionState.setState({ streamLive: false });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Puts the first answers into the cache as `main.tsx` does, then mounts the page. Returns when they arrived. */
  async function openAfterFirstAnswers(): Promise<number> {
    useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: true });
    client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
    const first = bootAnswerQueries(Promise.resolve()).map((query) => client.prefetchQuery(query));
    await wait(10);
    await Promise.all(first);
    const arrivedAt = Date.now();
    render(<QueryClientProvider client={client}><PageStatusSync /></QueryClientProvider>);
    return arrivedAt;
  }

  it.each([30_000, 1_000])('shows a change that the server read during a slow first read (first answers %i ms old)', async (age) => {
    bundle = { revision: 1, feeds: { trackerStatus: MISSING }, ages: { trackerStatus: age } };
    full = { revision: 2, feeds: { trackerStatus: SAVED }, ages: { trackerStatus: 2_900 }, takes: 3_000 };
    await openAfterFirstAnswers();
    expect(client.getQueryData(TRACKER)).toEqual(MISSING);
    await wait(3_100);
    expect(fullReadEndedAt).toBeGreaterThan(0);
    expect(client.getQueryData(TRACKER)).toEqual(SAVED);
  });

  it('keeps the date of the first answers when nothing changed', async () => {
    bundle = { revision: 1, feeds: { trackerStatus: MISSING }, ages: { trackerStatus: 45_000 } };
    full = { revision: 1, feeds: { trackerStatus: MISSING }, ages: { trackerStatus: 45_000 }, takes: 100 };
    const arrivedAt = await openAfterFirstAnswers();
    await wait(1_000);
    expect(fullReadEndedAt).toBeGreaterThan(0);
    expect(client.getQueryState(TRACKER)?.dataUpdatedAt).toBeLessThanOrEqual(arrivedAt);
  });

  it('keeps a click over a shared answer with a higher revision that was read before it', async () => {
    bundle = { revision: 1, feeds: { deaconPause: { paused: false } }, ages: { deaconPause: 30_000 } };
    full = { revision: 2, feeds: { deaconPause: { paused: false } }, ages: { deaconPause: 2_900 }, takes: 3_000 };
    await openAfterFirstAnswers();
    await wait(1_000);
    client.setQueryData(DEACON_PAUSE_QUERY_KEY, { paused: true });
    await wait(2_500);
    expect(fullReadEndedAt).toBeGreaterThan(0);
    expect(client.getQueryData(DEACON_PAUSE_QUERY_KEY)).toEqual({ paused: true });
  });

  it('shows a mute from another tab after speech began between the two reads', async () => {
    bundle = { revision: 1, feeds: { ttsControl: TTS }, ages: { ttsControl: 30_000 } };
    full = { ...bundle, takes: 100 };
    const arrivedAt = await openAfterFirstAnswers();
    // The page holds the stream once its first full read has answered.
    await wait(1_000);
    act(() => { for (const listener of streams) listener({ revision: 1, changed: [], speaking: true }); });
    expect(client.getQueryData(TTS_CONTROL_QUERY_KEY)).toMatchObject({ muted: false, speaking: true });

    full = { revision: 2, feeds: { ttsControl: { ...TTS, muted: true, speaking: true } }, ages: { ttsControl: 2_900 }, takes: 3_000 };
    changed(2, ['ttsControl']);
    await wait(3_100);
    expect(client.getQueryData(TTS_CONTROL_QUERY_KEY)).toMatchObject({ muted: true, speaking: true });
    expect(client.getQueryState(TTS_CONTROL_QUERY_KEY)?.dataUpdatedAt).toBeLessThanOrEqual(arrivedAt);
  });
});
