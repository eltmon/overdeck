import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectSessionTree, SessionNode } from '@overdeck/contracts';
import { sessionTreesQueryKey, useDeckProjects } from '../useDeckProjects';
import type { ProjectData } from '../../../CommandDeck/projectsData';
import { usePageStatusPush } from '../../../../lib/pageStatusPush';

type Feature = ProjectData['features'][number];
const feature = (issueId: string): Feature => ({ issueId } as Feature);
const session = (sessionId: string, presence: SessionNode['presence'] = 'active'): SessionNode =>
  ({ sessionId, presence } as SessionNode);
const tree = (projectKey: string, features: Array<[string, SessionNode[]]>): ProjectSessionTree =>
  ({ projectKey, features: features.map(([issueId, sessions]) => ({ issueId, sessions })) } as unknown as ProjectSessionTree);

const projects: ProjectData[] = [
  { key: 'alpha', name: 'alpha', path: '/p/alpha', features: [feature('ALP-1'), feature('ALP-2')] },
  { key: 'beta', name: 'beta', path: '/p/beta', features: [feature('BET-1'), feature('BET-2')] },
];

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], projects);
  client.setQueryData(sessionTreesQueryKey('alpha,beta'), [
    tree('alpha', [['ALP-1', [session('a1')]], ['ALP-2', [session('a2')]]]),
    tree('beta', [['BET-1', [session('b1')]], ['BET-2', [session('b2')]]]),
  ]);
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useDeckProjects (PAN-5293 §6.1)', () => {
  it('merges session trees into features', () => {
    const { result } = renderHook(() => useDeckProjects(), { wrapper });
    expect(result.current.projects).toBe(projects);
    expect(result.current.isFetched).toBe(true);
    const alpha = result.current.projectsWithSessions[0]!;
    expect(alpha.features[0]!.sessions?.map((s) => s.sessionId)).toEqual(['a1']);
    expect(Object.keys(result.current.sessionTreeMap)).toEqual(['alpha', 'beta']);
  });

  it('keeps the identity of untouched projects and features when one project tree changes', async () => {
    const { result } = renderHook(() => useDeckProjects(), { wrapper });
    const before = result.current.projectsWithSessions;
    const [alphaTree, betaTree] = client.getQueryData<ProjectSessionTree[]>(sessionTreesQueryKey('alpha,beta'))!;
    const newSessions = [session('b1', 'idle')];
    const nextBeta = {
      ...betaTree!,
      features: [{ ...betaTree!.features[0]!, sessions: newSessions }, betaTree!.features[1]!],
    } as ProjectSessionTree;

    act(() => {
      client.setQueryData(sessionTreesQueryKey('alpha,beta'), [alphaTree, nextBeta]);
    });

    await waitFor(() => expect(result.current.projectsWithSessions).not.toBe(before));
    const after = result.current.projectsWithSessions;
    expect(after[0]).toBe(before[0]);
    expect(after[0]!.features[0]).toBe(before[0]!.features[0]);
    expect(after[0]!.features[1]).toBe(before[0]!.features[1]);
    expect(after[1]).not.toBe(before[1]);
    // Structural sharing in react-query copies the changed path, so compare by value.
    expect(after[1]!.features[0]!.sessions).toEqual(newSessions);
    expect(after[1]!.features[0]).not.toBe(before[1]!.features[0]);
    expect(after[1]!.features[1]).toBe(before[1]!.features[1]);
  });

  it('reports sessionTreesLoaded false until the session-tree query answers, then true', async () => {
    client.removeQueries({ queryKey: ['session-trees'] });
    let answer: (trees: ProjectSessionTree[]) => void = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      answer = (trees) => resolve(new Response(JSON.stringify({ trees }), { status: 200 }));
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useDeckProjects(), { wrapper });
    expect(result.current.isFetched).toBe(true);
    expect(result.current.sessionTreesLoaded).toBe(false);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    await act(async () => {
      answer([tree('alpha', [['ALP-1', [session('a1')]]])]);
    });
    await waitFor(() => expect(result.current.sessionTreesLoaded).toBe(true));
    expect(result.current.projectsWithSessions[0]!.features[0]!.sessions?.map((s) => s.sessionId)).toEqual(['a1']);
  });

  it('does not call a tree that was never read loaded, but does accept old data (PAN-7164)', async () => {
    client.removeQueries({ queryKey: ['session-trees'] });
    let since: string | null = null;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ trees: [{ ...tree('alpha', []), stale: { since } }] }), { status: 200 })));

    const { result } = renderHook(() => useDeckProjects(), { wrapper });
    await waitFor(() => expect(result.current.sessionTreeMap['alpha']).toBeDefined());
    expect(result.current.sessionTreesLoaded).toBe(false);

    since = '2026-12-24T01:00:00.000Z';
    await act(async () => { await client.refetchQueries({ queryKey: ['session-trees'] }); });
    await waitFor(() => expect(result.current.sessionTreesLoaded).toBe(true));
  });

  it('keeps the previous sessions while a new project set loads', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const { result } = renderHook(() => useDeckProjects(), { wrapper });
    expect(result.current.sessionTreesLoaded).toBe(true);

    const gamma: ProjectData = { key: 'gamma', name: 'gamma', path: '/p/gamma', features: [feature('GAM-1')] };
    act(() => {
      client.setQueryData(['command-deck-projects'], [...projects, gamma]);
    });

    await waitFor(() => expect(result.current.projects).toHaveLength(3));
    expect(result.current.sessionTreesLoaded).toBe(true);
    expect(result.current.projectsWithSessions[0]!.features[0]!.sessions?.map((s) => s.sessionId)).toEqual(['a1']);
    expect(result.current.projectsWithSessions[1]!.features[1]!.sessions?.map((s) => s.sessionId)).toEqual(['b2']);
  });
});

describe('useDeckProjects while the server announces changes (PAN-7355)', () => {
  const START = '2026-12-24T10:00:00.000Z';
  let scan: string;
  let asleep: boolean;
  let deferred: boolean;
  const treeReads = vi.fn();
  const listReads = vi.fn();
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const secondsSinceStart = () => Math.floor((Date.now() - Date.parse(START)) / 1000);

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(START) + 60_000 });
    scan = 'ready';
    asleep = false;
    deferred = false;
    client = new QueryClient();
    usePageStatusPush.setState({ pushed: new Set(['deckProjects', 'sessionTrees']) });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/session-trees')) {
        treeReads();
        const live = { ...session('live'), startedAt: START, duration: secondsSinceStart() };
        const ended = { ...session('ended', 'ended'), startedAt: START, endedAt: START, duration: 5 };
        const unknown = { ...session('unknown'), startedAt: START, duration: null };
        return Response.json({ trees: [tree('alpha', [['ALP-1', [live, ended, unknown]]])] });
      }
      if (url.startsWith('/api/registered-projects')) return Response.json([{ key: 'alpha', path: '/p/alpha' }]);
      listReads();
      return Response.json({ issues: [], scan: { projects: { alpha: { state: scan, ...(deferred ? { deferred } : {}), ...(asleep ? { asleep } : {}) } } } });
    }));
  });
  afterEach(() => { cleanup(); usePageStatusPush.setState({ pushed: new Set() }); vi.useRealTimers(); });

  async function open() {
    const view = renderHook(() => useDeckProjects(), { wrapper });
    await wait(1_000);
    treeReads.mockClear();
    listReads.mockClear();
    return view.result;
  }

  it('reads nothing in 2 minutes, and counts the duration of a running session on', async () => {
    const result = await open();
    const durations = () => result.current.sessionTreeMap['alpha']!.features[0]!.sessions.map(({ duration }) => duration);
    const key = sessionTreesQueryKey('alpha');
    const readAt = client.getQueryState(key)!.dataUpdatedAt;
    const [before] = durations();
    await wait(120_000);
    expect(listReads).not.toHaveBeenCalled();
    expect(treeReads).not.toHaveBeenCalled();
    expect(durations()).toEqual([before! + 120, 5, null]);
    // A change that the server found meanwhile must still count as newer.
    expect(client.getQueryState(key)!.dataUpdatedAt).toBe(readAt);
  });

  it('still asks every 5 s while a project waits for its scan', async () => {
    scan = 'waiting';
    await open();
    await wait(20_000);
    expect(listReads).toHaveBeenCalledTimes(4);
  });

  it('does not ask every 5 s for a sleeping project that no scan will reach (PAN-7684)', async () => {
    scan = 'waiting';
    asleep = true;
    const result = await open();
    await wait(60_000);
    expect(listReads).not.toHaveBeenCalled();
    expect(result.current.projects[0]!.scan).toBe('asleep');
  });

  it('does not ask every 5 s because of a project that is not read on purpose (PAN-7681)', async () => {
    [scan, deferred] = ['waiting', true];
    await open();
    await wait(20_000);
    expect(listReads).not.toHaveBeenCalled();
  });

  it('polls both every 30 s while they are not announced', async () => {
    usePageStatusPush.setState({ pushed: new Set() });
    await open();
    await wait(60_000);
    expect(listReads).toHaveBeenCalledTimes(2);
    expect(treeReads).toHaveBeenCalledTimes(2);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
