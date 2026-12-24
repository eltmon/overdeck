/** PAN-7177 — how many requests an idle tab's own pollers send in one minute, visible and hidden. */
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectData } from '../components/CommandDeck/projectsData';
import { useScheduledMessages } from '../components/chat/scheduledMessages';
import { useContainerStats } from '../components/frame/deck/useContainerStats';
import { useIssueCosts } from '../components/frame/deck/useIssueCosts';
import { useConnectionState } from '../lib/connectionState';
import { useNotificationPauseSync } from '../lib/notificationPause';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../lib/queryClientOptions';
import { setTabHidden } from '../test-utils/tabVisibility';
import { BackendHealthPoller, CliproxyDownBanner } from './AppHealthHosts';

const ANSWERS: Record<string, unknown> = {
  '/api/version': { version: '1.0.0' },
  '/api/cliproxy/status': { running: true },
  '/api/resources?view=containers': { containers: [], agents: [], updatedAt: '' },
  '/api/costs/by-issue': { issues: [] },
  '/api/notifications/pause': { paused: false, until: null },
  '/api/conversations/conv-a/scheduled-messages': { supported: true, limit: null, messages: [] },
};
let down = new Set<string>();
const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
  down.has(String(input)) ? new Response('down', { status: 503 }) : new Response(JSON.stringify(ANSWERS[String(input)] ?? {})));

const project = { features: [{ resourceDetails: { dockerContainerCount: 1 } }] } as unknown as ProjectData;

function Tab() {
  useNotificationPauseSync();
  useIssueCosts();
  // A new array on every render, as the deck gives it.
  useContainerStats([project]);
  useScheduledMessages('conv-a', true);
  return <><BackendHealthPoller /><CliproxyDownBanner /></>;
}

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function requestsIn(ms: number): Promise<Record<string, number>> {
  fetchMock.mockClear();
  await wait(ms);
  const counts: Record<string, number> = {};
  for (const [url] of fetchMock.mock.calls) counts[String(url)] = (counts[String(url)] ?? 0) + 1;
  return counts;
}

describe('requests of an idle tab (PAN-7177)', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    down = new Set();
    useConnectionState.setState({ serverReachable: true, restarting: false, streamLive: true });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })}><Tab /></QueryClientProvider>);
    await wait(100);
  });
  afterEach(() => { cleanup(); ANSWERS['/api/cliproxy/status'] = { running: true }; setTabHidden(false); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('sends 13 a minute while visible (42 before)', async () => {
    expect(await requestsIn(60_000)).toEqual({
      '/api/version': 1,
      '/api/cliproxy/status': 1,
      '/api/costs/by-issue': 1,
      '/api/resources?view=containers': 2,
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

  it('recovers within 5 s when a probe calls the server unreachable while the stream is live', async () => {
    act(() => useConnectionState.getState().setServerReachable(false));
    await wait(5_100);
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it('checks CLIProxy every 10 s while it is down', async () => {
    ANSWERS['/api/cliproxy/status'] = { running: false };
    await wait(60_000);
    expect((await requestsIn(60_000))['/api/cliproxy/status']).toBe(6);
  });
});
