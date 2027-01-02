/** PAN-7177, PAN-7355 — how many requests an idle tab's own pollers send in one minute: visible, hidden, while Overdeck speaks and without the event stream. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The open `pan.subscribePageStatus` streams. */
const streams = vi.hoisted(() => new Set<(value: object) => void>());
vi.mock('../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/wsTransport')>()),
  getTransport: () => ({ subscribe: (_connect: unknown, listener: (value: object) => void) => { streams.add(listener); return () => { streams.delete(listener); }; } }),
}));
vi.mock('../components/shared/ModelPicker/ModelPicker', () => ({ useAvailableModels: () => ({ groups: [] }) }));
// The updater itself is its own test's; here only its close matters.
vi.mock('./LazyHosts', () => ({ UpdateDialog: ({ onClose }: { onClose: () => void }) => <button type="button" onClick={onClose}>Close updater</button> }));

import { FeatureItem } from '../components/CommandDeck/ProjectTree/FeatureItem';
import type { ProjectFeature } from '../components/CommandDeck/ProjectTree/ProjectNode';
import { useScheduledMessages } from '../components/chat/scheduledMessages';
import { DialogProvider } from '../components/DialogProvider';
import { useDeckProjects } from '../components/frame/deck/useDeckProjects';
import { useAskingConversations } from '../components/epics/useEpicList';
import { useWorkspacesSectionRows } from '../components/frame/useWorkspacesSectionRows';
import { NeedsYouSync } from '../components/NeedsYouSync';
import { PageStatusSync } from '../components/PageStatusSync';
import { useOnlineMachineCount } from '../components/sidebar/MachinesNavItem';
import { useTtsControl } from '../components/tts/ttsControlModel';
import { useIssueCosts } from '../components/frame/deck/useIssueCosts';
import { useConversationSearchStatus } from '../hooks/useConversationSearchStatus';
import { useOverdeckBusy } from '../hooks/useOverdeckBusy';
import { unavailableSystemHealthSnapshot, useSystemHealth } from '../hooks/useSystemHealth';
import { useConnectionState } from '../lib/connectionState';
import { useFlywheelRunning } from '../lib/flywheelApi';
import { useNotificationPauseSync } from '../lib/notificationPause';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../lib/queryClientOptions';
import { useDashboardStore } from '../lib/store';
import { useDecisions } from '../lib/useDecisions';
import { setTabHidden } from '../test-utils/tabVisibility';
import { BackendHealthPoller, CliproxyDownBanner, UpdateDialogHost } from './AppHealthHosts';

const ANSWERS: Record<string, unknown> = {
  '/api/version': { version: '1.0.0' },
  '/api/cliproxy/status': { running: true },
  '/api/costs/by-issue': { issues: [] },
  '/api/notifications/pause': { paused: false, until: null },
  '/api/conversations/conv-a/scheduled-messages': { supported: true, limit: null, messages: [] },
};
let down = new Set<string>();
/** Routes the server answers with a refusal. */
const refused = new Map<string, { status: number; body: object }>();
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const refusal = refused.get(String(input));
  if (refusal) return Response.json(refusal.body, { status: refusal.status });
  return down.has(String(input)) ? new Response('down', { status: 503 }) : new Response(JSON.stringify(ANSWERS[String(input)] ?? {}));
});

function Tab() {
  useNotificationPauseSync();
  useIssueCosts();
  useScheduledMessages('conv-a', true);
  return <><BackendHealthPoller /><CliproxyDownBanner /></>;
}

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function requestsIn(ms: number, during: () => Promise<void> = () => wait(ms)): Promise<Record<string, number>> {
  fetchMock.mockClear();
  await during();
  const counts: Record<string, number> = {};
  for (const [url] of fetchMock.mock.calls) counts[String(url)] = (counts[String(url)] ?? 0) + 1;
  return counts;
}

describe('requests of an idle tab (PAN-7177)', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    down = new Set();
    refused.clear();
    useConnectionState.setState({ serverReachable: true, restarting: false, streamLive: true });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><Tab /></QueryClientProvider>);
    await wait(100);
  });
  afterEach(() => { cleanup(); ANSWERS['/api/cliproxy/status'] = { running: true }; setTabHidden(false); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('sends 11 a minute while visible (42 before)', async () => {
    expect(await requestsIn(60_000)).toEqual({
      '/api/version': 1,
      '/api/cliproxy/status': 1,
      '/api/costs/by-issue': 1,
      '/api/notifications/pause': 4,
      '/api/conversations/conv-a/scheduled-messages': 4,
    });
  });

  it('sends 2 a minute while hidden (38 before), and reads again when shown', async () => {
    act(() => setTabHidden(true));
    await wait(60_000);
    expect(await requestsIn(60_000)).toEqual({ '/api/version': 1, '/api/notifications/pause': 1 });

    fetchMock.mockClear();
    act(() => setTabHidden(false));
    await wait(100);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    for (const url of Object.keys(ANSWERS)) expect(urls).toContain(url);
  });

  it('reads the version once when the operator closes the updater (PAN-7787)', async () => {
    cleanup();
    const client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
    const view = render(<QueryClientProvider client={client}><BackendHealthPoller /><UpdateDialogHost isOpen onClose={() => {}} /></QueryClientProvider>);
    await wait(100);
    const requests = await requestsIn(100, async () => {
      act(() => view.getByRole('button', { name: 'Close updater' }).click());
      await wait(100);
    });
    expect(requests).toEqual({ '/api/version': 1 });
  });

  it('asks for the version every 5 s once the stream is down', async () => {
    act(() => useConnectionState.getState().setStreamLive(false));
    expect((await requestsIn(60_000))['/api/version']).toBe(12);
  });

  it('notices within 5 s that a server that refused the version answers again', async () => {
    down.add('/api/version');
    await wait(62_000);
    expect(useConnectionState.getState().serverReachable).toBe(false);
    down.clear();
    await wait(5_100);
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it('never calls a server unreachable that refuses a teammate the version (PAN-8446)', async () => {
    refused.set('/api/version', { status: 403, body: { code: 'team-route-not-shared' } });
    const seen: boolean[] = [];
    const unsubscribe = useConnectionState.subscribe((state) => { seen.push(state.serverReachable); });
    await wait(62_000);
    unsubscribe();
    expect(seen).not.toContain(false);
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it('calls a server unreachable that answers every version poll with another 403 (PAN-8446)', async () => {
    refused.set('/api/version', { status: 403, body: { code: 'host-not-allowed' } });
    await wait(62_000);
    expect(useConnectionState.getState().serverReachable).toBe(false);
  });

  it('recovers within 5 s when a probe calls the server unreachable while the stream is live', async () => {
    act(() => useConnectionState.getState().setServerReachable(false));
    await wait(5_100);
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it.each([true, false])('checks CLIProxy every 10 s while it is down, and shows the strip only when it is needed (%s)', async (needed) => {
    ANSWERS['/api/cliproxy/status'] = { running: false, needed };
    await wait(60_000);
    expect(screen.queryAllByRole('button', { name: 'Restart CLIProxy' })).toHaveLength(needed ? 1 : 0);
    expect((await requestsIn(60_000))['/api/cliproxy/status']).toBe(6);
  });
});

describe('requests of an idle Command Deck (PAN-7355)', () => {
  const TTS = { enabled: true, muted: false, volume: 1, mutedIssueCount: 0, speaking: false, daemon: { phase: 'healthy', pid: 7 } };
  const FEATURE = {
    issueId: 'PAN-821', title: 'Test', projectName: 'alpha', branch: 'feature/pan-821', status: 'has_state', stateLabel: 'In Progress',
    agentStatus: null, hasPlanning: true, hasPrd: true, hasState: true, isShadow: false, isRally: false, resourceSources: ['workspace'],
    resourceDetails: {
      hasWorkspace: true, workspacePaths: [], localBranchCount: 0, localBranchNames: [], remoteBranchCount: 0, remoteBranchNames: [],
      tmuxSessionCount: 0, tmuxSessionNames: [], prs: [], hasXbrief: false, hasTasks: false, hasPrd: false, dockerContainerCount: 1, dockerContainerNames: [], conversations: [],
    },
  };
  /** The small answers, which come with the shared read, by their own route. */
  const SMALL: Record<string, [string, unknown]> = {
    ttsControl: ['/api/tts/control', TTS],
    notificationPause: ['/api/notifications/pause', { paused: false, until: null }],
    diskAlert: ['/api/disk-alert', { level: 'ok' }],
    cliproxy: ['/api/cliproxy/status', { running: true }],
    harnessAutoUpdate: ['/api/harness-auto-update', { failures: [] }],
    deftIssues: ['/api/deft/issues', { issues: [] }],
    scheduledMessages: ['/api/conversations/conv-a/scheduled-messages', {}],
    workspaceStacks: ['', { 'PAN-821': 'healthy' }],
  };
  /** The large answers: the shared read has only the time since each changed. */
  const LARGE: Record<string, [string, unknown]> = {
    conversations: ['/api/conversations', []],
    workspaceRegistry: ['/api/workspace-registry', { workspaces: [] }],
    systemHealth: ['/api/system/health', { ...unavailableSystemHealthSnapshot(), state: 'healthy' }],
    machines: ['/api/machines', { links: [] }],
    githubApp: ['/api/github/app', { check: null, missingSince: null }],
    conversationSearch: ['/api/settings/conversation-search/status', { enabled: false }],
    mergeTrain: ['/api/merge-train/generations', []],
    deckProjects: ['/api/issues/resource-allocated', { issues: [FEATURE], scan: { projects: { alpha: { state: 'ready' } } } }],
    sessionTrees: ['/api/session-trees', { trees: [{ projectKey: 'alpha', features: [{ issueId: 'PAN-821', title: 'Test', sessions: [] }] }] }],
    flywheelStatus: ['/api/flywheel/status', { run: 'running', lastTick: null, previousRun: null }],
  };
  const answers: Record<string, unknown> = {
    ...ANSWERS,
    '/api/epics': [],
    '/api/registered-projects': [{ key: 'alpha', path: '/p/alpha' }],
    '/api/workspaces/PAN-821': { exists: true, issueId: 'PAN-821', hasDocker: true, containers: {} },
    '/api/needs-you/feeds': { revision: 1, feeds: {}, unanswered: [] },
    ...Object.fromEntries([...Object.values(SMALL), ...Object.values(LARGE)]),
    '/api/conversations/conv-a/scheduled-messages': { supported: true, limit: null, messages: [] },
    '/api/page-status': {
      revision: 1, unanswered: [],
      feeds: Object.fromEntries(Object.entries(SMALL).map(([name, [, answer]]) => [name, answer])),
      ages: { ...Object.fromEntries(Object.keys(SMALL).map((name) => [name, 0])), ...Object.fromEntries(Object.keys(LARGE).map((name) => [name, 3_600_000])) },
    },
  };
  const deckFetch = vi.fn(async (input: RequestInfo | URL) => Response.json(answers[String(input).split('?')[0]!] ?? {}));

  function Deck() {
    useNotificationPauseSync();
    useIssueCosts();
    useScheduledMessages('conv-a', true);
    useOverdeckBusy();
    useSystemHealth();
    useOnlineMachineCount();
    useDecisions();
    useConversationSearchStatus();
    useFlywheelRunning();
    useTtsControl();
    useWorkspacesSectionRows(null);
    useAskingConversations();
    const { projectsWithSessions } = useDeckProjects();
    return <>
      <NeedsYouSync /><PageStatusSync /><BackendHealthPoller /><CliproxyDownBanner />
      {projectsWithSessions.flatMap(({ features }) => features).map((feature) => (
        <FeatureItem key={feature.issueId} feature={feature as ProjectFeature} isSelected={false} onSelect={() => {}} />
      ))}
    </>;
  }

  async function requestsIn(ms: number, during: () => Promise<void> = () => wait(ms)): Promise<Record<string, number>> {
    deckFetch.mockClear();
    await during();
    const counts: Record<string, number> = {};
    for (const [url] of deckFetch.mock.calls) { const path = String(url).split('?')[0]!; counts[path] = (counts[path] ?? 0) + 1; }
    return counts;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', deckFetch);
    localStorage.clear();
    useConnectionState.setState({ serverReachable: true, restarting: false, sessionAuthFailed: false, streamLive: true });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><DialogProvider><Deck /></DialogProvider></QueryClientProvider>);
    await wait(10_000);
  });
  afterEach(() => { cleanup(); useConnectionState.setState({ streamLive: false }); vi.unstubAllGlobals(); vi.useRealTimers(); });

  const QUIET = {
    '/api/version': 1,
    '/api/page-status': 1,
    '/api/needs-you/feeds': 1,
    '/api/costs/by-issue': 1,
    // The epics of the Workspaces section (PAN-7139) are not announced.
    '/api/epics': 2,
  };

  it('sends fewer than 10 a minute when nothing changes, with a container running', async () => {
    const requests = await requestsIn(60_000);
    expect(requests).toEqual(QUIET);
    expect(Object.values(requests).reduce((sum, count) => sum + count, 0)).toBeLessThan(10);
  });

  it('shows an agent its cost without a request of its own (PAN-7320)', async () => {
    const trees = answers['/api/session-trees'];
    const costs = answers['/api/costs/by-issue'];
    const session = { type: 'work', sessionId: 'agent-pan-821', model: 'claude-sonnet-4-6', startedAt: '2026-12-01T00:00:00.000Z', duration: 3600, status: 'stopped', presence: 'ended' };
    answers['/api/session-trees'] = { trees: [{ projectKey: 'alpha', features: [{ issueId: 'PAN-821', title: 'Test', sessions: [session] }] }] };
    answers['/api/costs/by-issue'] = { issues: [{ issueId: 'PAN-821', totalCost: 3, byModel: {}, byStage: {}, agentCosts: { 'agent-pan-821': 1.25 } }] };
    try {
      // A tab that opens with these answers, in place of the one of beforeEach.
      cleanup();
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><DialogProvider><Deck /></DialogProvider></QueryClientProvider>);
      await wait(10_000);

      expect(document.body).toHaveTextContent('$1.25');
      expect(await requestsIn(60_000)).toEqual(QUIET);
    } finally {
      answers['/api/session-trees'] = trees;
      answers['/api/costs/by-issue'] = costs;
    }
  });

  it('sends the same while Overdeck speaks 6 times in that minute', async () => {
    const say = (speaking: boolean) => act(() => { for (const listener of streams) listener({ revision: 1, changed: [], speaking }); });
    expect(await requestsIn(60_000, async () => {
      for (let time = 0; time < 6; time += 1) {
        act(() => useDashboardStore.setState({ ttsActivity: [{ id: `said-${time}` }] } as never));
        say(true);
        await wait(4_000);
        say(false);
        await wait(6_000);
      }
    })).toEqual(QUIET);
  });

  it('polls each route at its old pace while the event stream is down', async () => {
    act(() => useConnectionState.getState().setStreamLive(false));
    await wait(1_000);
    const requests = await requestsIn(60_000);
    // PAN-8031: a row of the left column asks for neither.
    for (const url of ['/api/workspaces/PAN-821', '/api/merge-train/generations', '/api/resources']) expect(requests[url], url).toBeUndefined();
    expect(requests).toMatchObject({
      '/api/conversations': 6,
      '/api/system/health': 4,
      '/api/conversations/conv-a/scheduled-messages': 4,
      '/api/session-trees': 2,
      '/api/issues/resource-allocated': 2,
      '/api/registered-projects': 2,
      '/api/machines': 2,
      '/api/flywheel/status': 2,
      '/api/github/app': 1,
      '/api/settings/conversation-search/status': 1,
      '/api/tts/control': 6,
      '/api/notifications/pause': 4,
    });
  });
});
