/**
 * PAN-3331 WI-2 (FR-2, FR-3, D-2): the workspace-registry git state and
 * fast-forward pull routes — fetch throttling, non-git rows, the issue-kind
 * refusal that protects sync-main semantics, and typed refusal pass-through.
 *
 * Resolver/writer/git-state calls are mocked, matching the convention in
 * workspace-registry-memory-phase.test.ts. Throttle tests use fake timers per
 * the repo's delay-test rule — no real waiting.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDataModeForTests, setDataModeState } from '../../../src/lib/network/data-mode.js';
import type { WorkspaceGitState, WorkspaceRow } from '../../../src/lib/workspaces/types.js';

const routeMocks = vi.hoisted(() => ({
  getWorkspaceById: vi.fn(),
  listWorkspaces: vi.fn(),
  archiveWorkspace: vi.fn(),
  unarchiveWorkspace: vi.fn(),
  setWorkspaceFavorite: vi.fn(),
  touchWorkspaceAccessed: vi.fn(),
  updateWorkspaceLayout: vi.fn(),
  readCurrentStatus: vi.fn(),
  readRecentObservations: vi.fn(),
  rejectUnsafeDashboardMutationRequest: vi.fn(),
  rejectUnauthorizedDashboardRequest: vi.fn(),
  getWorkspaceGitState: vi.fn(),
  pullWorkspaceFastForward: vi.fn(),
  knownRemoteHead: vi.fn(),
  issueTarget: vi.fn(),
}));

vi.mock('../../../src/lib/workspaces/issue-target.js', () => ({ issueTarget: routeMocks.issueTarget }));

vi.mock('../../../src/lib/workspaces/remote-head.js', () => ({ knownRemoteHead: routeMocks.knownRemoteHead }));

vi.mock('../../../src/lib/workspaces/resolver.js', () => ({
  getWorkspaceById: routeMocks.getWorkspaceById,
  listWorkspaces: routeMocks.listWorkspaces,
  listProjects: () => [],
  getProjectByKey: () => null,
}));

vi.mock('../../../src/lib/workspaces/writer.js', () => ({
  archiveWorkspace: routeMocks.archiveWorkspace,
  unarchiveWorkspace: routeMocks.unarchiveWorkspace,
  setWorkspaceFavorite: routeMocks.setWorkspaceFavorite,
  touchWorkspaceAccessed: routeMocks.touchWorkspaceAccessed,
  updateWorkspaceLayout: routeMocks.updateWorkspaceLayout,
}));

vi.mock('../../../src/lib/workspaces/git-state.js', () => ({
  getWorkspaceGitState: routeMocks.getWorkspaceGitState,
  pullWorkspaceFastForward: routeMocks.pullWorkspaceFastForward,
}));

vi.mock('../../../src/lib/memory/rollup.js', () => ({
  readCurrentStatus: routeMocks.readCurrentStatus,
  readRecentObservations: routeMocks.readRecentObservations,
}));

vi.mock('../../../src/dashboard/server/routes/dashboard-auth.js', () => ({
  rejectUnsafeDashboardMutationRequest: routeMocks.rejectUnsafeDashboardMutationRequest,
  rejectUnauthorizedDashboardRequest: routeMocks.rejectUnauthorizedDashboardRequest,
}));

import { workspaceRegistryRouteLayer } from '../../../src/dashboard/server/routes/workspace-registry.js';

function baseWorkspace(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: 'ws-main',
    projectId: 'overdeck',
    kind: 'main',
    name: 'main',
    path: '/repo',
    branchName: 'main',
    parentBranch: null,
    parentBranchGuessed: false,
    isGitRepository: true,
    issueId: null,
    layoutConfig: null,
    isFavorite: false,
    isArchived: false,
    title: null,
    createdAt: 1,
    lastAccessedAt: 1,
    ...overrides,
  };
}

function gitState(overrides: Partial<WorkspaceGitState> = {}): WorkspaceGitState {
  return {
    branch: 'main',
    detached: false,
    dirtyFiles: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    upstreamRef: 'origin/main',
    recentRemoteCommits: [],
    fetchedAt: null,
    fetchFailed: false,
    target: null,
    ...overrides,
  };
}

interface RouteResponse {
  status: number;
  body: Record<string, unknown>;
}

async function call(method: string, url: string, body?: unknown): Promise<RouteResponse> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(workspaceRegistryRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

/** How many reads ran a `git fetch`. */
const fetches = () => routeMocks.getWorkspaceGitState.mock.calls.filter((c) => c[1]?.fetch === true).length;

/** Each test uses its own path so the module-level fetch throttle never leaks between them. */
let pathCounter = 0;
function uniquePath(): string {
  pathCounter += 1;
  return `/repo/case-${pathCounter}`;
}

beforeEach(() => {
  for (const mock of Object.values(routeMocks)) mock.mockReset();
  routeMocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(null);
  routeMocks.rejectUnauthorizedDashboardRequest.mockReturnValue(null);
  routeMocks.readCurrentStatus.mockResolvedValue(undefined);
  routeMocks.readRecentObservations.mockResolvedValue([]);
  routeMocks.getWorkspaceGitState.mockResolvedValue(gitState());
  routeMocks.knownRemoteHead.mockResolvedValue(null);
  routeMocks.issueTarget.mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  resetDataModeForTests();
});

describe('GET /api/workspace-registry/:id/git (FR-2)', () => {
  it('returns the git state for a known workspace', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ behind: 3, ahead: 1 }));

    const response = await call('GET', '/api/workspace-registry/ws-main/git');

    expect(response.status).toBe(200);
    expect(response.body.git).toMatchObject({ behind: 3, ahead: 1, upstreamRef: 'origin/main' });
  });

  it('returns 404 for an unknown workspace', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(undefined);

    const response = await call('GET', '/api/workspace-registry/nope/git');

    expect(response.status).toBe(404);
    expect(routeMocks.getWorkspaceGitState).not.toHaveBeenCalled();
  });

  it('returns git:null for a non-git workspace without shelling out', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ isGitRepository: false, path: uniquePath() }));

    const response = await call('GET', '/api/workspace-registry/ws-main/git');

    expect(response.status).toBe(200);
    expect(response.body.git).toBeNull();
    expect(routeMocks.getWorkspaceGitState).not.toHaveBeenCalled();
  });

  it('does not fetch unless a refresh is requested, also for fetch=1 of an older page', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));

    await call('GET', '/api/workspace-registry/ws-main/git');
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=0');
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=1');

    expect(routeMocks.getWorkspaceGitState).toHaveBeenCalledTimes(3);
    for (const callArgs of routeMocks.getWorkspaceGitState.mock.calls) {
      expect(callArgs[1]).toEqual({ fetch: false, target: null });
    }
  });

  it('fetches on the first refresh and skips repeats inside the throttle window', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null }));

    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    expect(routeMocks.getWorkspaceGitState.mock.calls[0]![1]).toEqual({ fetch: true, target: null });

    vi.advanceTimersByTime(29_000);
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    expect(routeMocks.getWorkspaceGitState.mock.calls[1]![1]).toEqual({ fetch: false, target: null });
  });

  it('fetches again once the throttle window has elapsed', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null }));

    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    vi.advanceTimersByTime(30_000);
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    expect(routeMocks.getWorkspaceGitState.mock.calls[1]![1]).toEqual({ fetch: true, target: null });
  });

  it('reports the last fetch time even on a throttled read', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null }));

    const fetched = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    const fetchedAt = (fetched.body.git as WorkspaceGitState).fetchedAt;
    vi.advanceTimersByTime(5_000);
    const throttled = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    expect(fetchedAt).toBeTypeOf('number');
    expect((throttled.body.git as WorkspaceGitState).fetchedAt).toBe(fetchedAt);
  });

  it('throttles per workspace path, not globally', async () => {
    vi.useFakeTimers();
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null }));

    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    await call('GET', '/api/workspace-registry/ws-a/git?fetch=refresh');
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    await call('GET', '/api/workspace-registry/ws-b/git?fetch=refresh');

    expect(routeMocks.getWorkspaceGitState.mock.calls[1]![1]).toEqual({ fetch: true, target: null });
  });
});

describe('fetches only after a change (PAN-7440)', () => {
  const read = async () => (await call('GET', '/api/workspace-registry/ws-main/git')).body.git as WorkspaceGitState;
  const github = (head: string, tracking: string, confirmedAt = 1) => routeMocks.knownRemoteHead.mockResolvedValue({ head, tracking, confirmedAt });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null }));
  });

  it('ten workspaces that nobody knows to have changed run no fetch and claim no read', async () => {
    for (let index = 0; index < 10; index += 1) {
      routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
      expect((await read()).fetchedAt).toBeNull();
    }
    expect(fetches()).toBe(0);
    expect(routeMocks.knownRemoteHead).toHaveBeenLastCalledWith(expect.any(String), 'origin/main');
  });

  it('fetches once for another head, and never again for the same one', async () => {
    github('b', 'a');
    expect((await read()).fetchedAt).toBe(1_000_000);
    for (let index = 0; index < 5; index += 1) {
      vi.advanceTimersByTime(60_000);
      expect((await read()).fetchedAt).toBe(1_000_000);
    }
    expect(fetches()).toBe(1);

    github('c', 'b');
    await read();
    expect(fetches()).toBe(2);
  });

  it('tries a failed fetch for the same head again after the window, until one succeeds', async () => {
    let online = false;
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch && online ? Date.now() : null, fetchFailed: options.fetch === true && !online }));
    github('b', 'a');
    expect((await read()).fetchFailed).toBe(true);
    vi.advanceTimersByTime(29_000);
    await read();
    expect(fetches()).toBe(1);
    online = true;
    vi.advanceTimersByTime(1_000);
    expect((await read()).fetchFailed).toBe(false);
    vi.advanceTimersByTime(60_000);
    await read();
    expect(fetches()).toBe(2);
  });

  it('does not fetch right after a push from here, when GitHub still names the head before it', async () => {
    github('a', 'a');
    await read();
    github('a', 'pushed');
    vi.advanceTimersByTime(60_000);
    await read();
    github('pushed', 'pushed');
    await read();
    expect(fetches()).toBe(0);
  });

  it('counts GitHub\'s confirmation as a read only while the heads agree, and only when it is later', async () => {
    github('a', 'a', 900_000);
    expect((await read()).fetchedAt).toBe(900_000);
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    expect((await read()).fetchedAt).toBe(1_000_000);
    github('a', 'a', 1_200_000);
    expect((await read()).fetchedAt).toBe(1_200_000);
    github('a', 'pushed', 1_300_000);
    expect((await read()).fetchedAt).toBe(1_000_000);
  });

  it('waits in low-data mode, and fetches for that head afterwards', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'test' });
    github('b', 'a');
    await read();
    expect(fetches()).toBe(0);
    setDataModeState({ setting: 'normal', low: false, reason: null });
    await read();
    expect(fetches()).toBe(1);
  });

  it('waits out the throttle window, and shares one fetch between two readers', async () => {
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    github('b', 'a');
    await read();
    expect(fetches()).toBe(1);
    vi.advanceTimersByTime(30_000);
    await Promise.all([read(), read()]);
    expect(fetches()).toBe(2);
  });

  it('does not ask about a checkout without a remote', async () => {
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ upstreamRef: null, hasUpstream: false }));
    await read();
    expect(routeMocks.knownRemoteHead).not.toHaveBeenCalled();
  });
});

describe('the target branch of an issue (PAN-8030)', () => {
  const target = { branch: 'main', ref: 'origin/main' };
  const read = async (query = '') => (await call('GET', `/api/workspace-registry/ws-issue/git${query}`)).body.git as WorkspaceGitState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ id: 'ws-issue', kind: 'issue', issueId: 'PAN-1', path: uniquePath() }));
    routeMocks.issueTarget.mockReturnValue(target);
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ upstreamRef: 'origin/feature/pan-1', fetchedAt: options.fetch ? Date.now() : null, target: { branch: 'main', behind: 2 } }));
  });

  it('answers the target beside the unchanged counts, and only opening the tab fetches nothing', async () => {
    expect(await read()).toMatchObject({ ahead: 0, behind: 0, target: { branch: 'main', behind: 2 }, fetchedAt: null });
    expect(routeMocks.getWorkspaceGitState.mock.calls.map((c) => c[1])).toEqual([{ fetch: false, target }]);
  });

  it('takes the target along on Refresh and on the fetch for a new head of the branch', async () => {
    await read('?fetch=refresh');
    vi.advanceTimersByTime(30_000);
    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'b', tracking: 'a', confirmedAt: 1 });
    await read();
    const fetching = routeMocks.getWorkspaceGitState.mock.calls.filter((c) => c[1]?.fetch === true);
    expect(fetching.map((c) => c[1])).toEqual([{ fetch: true, target }, { fetch: true, target }]);
  });

  it('does not count GitHub\'s word about the feature branch as a read of the remote', async () => {
    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'a', tracking: 'a', confirmedAt: 1_200_000 });
    expect((await read()).fetchedAt).toBeNull();
    await read('?fetch=refresh');
    expect((await read()).fetchedAt).toBe(1_000_000);
  });

  it('answers target null for a main row', async () => {
    routeMocks.issueTarget.mockReturnValue(null);
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState());
    expect(await read()).toEqual(gitState());
  });
});

describe('unknown state passes through the route (review cycle 4)', () => {
  it('returns dirtyFiles null rather than zero when git could not read the status', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ dirtyFiles: null }));

    const response = await call('GET', '/api/workspace-registry/ws-main/git');

    expect((response.body.git as WorkspaceGitState).dirtyFiles).toBeNull();
  });

  it('returns fetchFailed so the card can say the counts were not refreshed', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ fetchFailed: true, fetchedAt: null }));

    const response = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    expect((response.body.git as WorkspaceGitState).fetchFailed).toBe(true);
  });
});

describe('failed-fetch warning is sticky (review cycle 5)', () => {
  /** A fetching read that fails, then a non-fetching poll, on one path. */
  function failingThenPolling(path: string) {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: null, fetchFailed: options.fetch === true }));
  }

  it('keeps the warning through the next background poll, which does not fetch', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    failingThenPolling(path);

    const failed = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    expect((failed.body.git as WorkspaceGitState).fetchFailed).toBe(true);

    // The band polls every 30s WITHOUT forcing a fetch; the helper reports
    // fetchFailed:false for that read, so only sticky route state can hold it.
    vi.advanceTimersByTime(30_000);
    const polled = await call('GET', '/api/workspace-registry/ws-main/git?fetch=0');

    expect((polled.body.git as WorkspaceGitState).fetchFailed).toBe(true);
  });

  it('keeps the warning on a read for a moved head that the throttle skips', async () => {
    vi.useFakeTimers();
    failingThenPolling(uniquePath());

    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'b', tracking: 'a', confirmedAt: 1 });
    await call('GET', '/api/workspace-registry/ws-main/git');
    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'c', tracking: 'a', confirmedAt: 2 });
    vi.advanceTimersByTime(5_000);
    const throttled = await call('GET', '/api/workspace-registry/ws-main/git');

    expect((throttled.body.git as WorkspaceGitState).fetchFailed).toBe(true);
    expect(fetches()).toBe(1);
  });

  it('clears the warning only once a fetch succeeds, and keeps it cleared', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: null, fetchFailed: options.fetch === true }));

    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    // The remote comes back; the next due fetch succeeds.
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: options.fetch ? Date.now() : null, fetchFailed: false }));
    vi.advanceTimersByTime(30_000);
    const recovered = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    expect((recovered.body.git as WorkspaceGitState).fetchFailed).toBe(false);

    const polled = await call('GET', '/api/workspace-registry/ws-main/git?fetch=0');
    expect((polled.body.git as WorkspaceGitState).fetchFailed).toBe(false);
  });

  it('does not leak one path failure onto another workspace', async () => {
    vi.useFakeTimers();
    const failingPath = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: failingPath }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      gitState({ fetchedAt: null, fetchFailed: options.fetch === true }));
    await call('GET', '/api/workspace-registry/ws-a/git?fetch=refresh');

    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ fetchedAt: 99, fetchFailed: false }));
    const other = await call('GET', '/api/workspace-registry/ws-b/git?fetch=refresh');

    expect((other.body.git as WorkspaceGitState).fetchFailed).toBe(false);
  });

  it('clears the warning after a successful pull', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    failingThenPolling(path);
    await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    routeMocks.pullWorkspaceFastForward.mockResolvedValue({ ok: true, state: gitState({ behind: 0 }) });
    const pulled = await call('POST', '/api/workspace-registry/ws-main/pull');
    expect((pulled.body.git as WorkspaceGitState).fetchFailed).toBe(false);

    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ fetchedAt: null, fetchFailed: false }));
    const polled = await call('GET', '/api/workspace-registry/ws-main/git?fetch=0');
    expect((polled.body.git as WorkspaceGitState).fetchFailed).toBe(false);
  });
});

describe('GET /api/workspace-registry/:id/git authentication', () => {
  it('rejects an unauthenticated read before fetching, since a fetch rewrites remote refs', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.rejectUnauthorizedDashboardRequest.mockReturnValue(
      new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    );

    const response = await call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');

    expect(response.status).toBe(401);
    expect(routeMocks.getWorkspaceGitState).not.toHaveBeenCalled();
  });
});

describe('fetch coalescing (concurrent refreshes)', () => {
  it('runs one git fetch for overlapping requests against the same checkout', async () => {
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    let resolveFetch: ((state: WorkspaceGitState) => void) | undefined;
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) => {
      if (!options.fetch) return gitState();
      return new Promise<WorkspaceGitState>((resolve) => { resolveFetch = resolve; });
    });

    // Both requests are in flight before either fetch resolves — the exact
    // window in which a check-then-await throttle starts two fetches.
    const first = call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    const second = call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh');
    await Promise.resolve();
    await Promise.resolve();
    resolveFetch?.(gitState({ fetchedAt: 1234 }));
    await Promise.all([first, second]);

    const fetching = routeMocks.getWorkspaceGitState.mock.calls.filter((c) => c[1]?.fetch === true);
    expect(fetching).toHaveLength(1);
  });

  it('both coalesced callers receive the fetched state', async () => {
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    routeMocks.getWorkspaceGitState.mockImplementation(async (_path: string, options: { fetch?: boolean }) =>
      (options.fetch ? gitState({ behind: 7, fetchedAt: 4242 }) : gitState()));

    const [first, second] = await Promise.all([
      call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh'),
      call('GET', '/api/workspace-registry/ws-main/git?fetch=refresh'),
    ]);

    expect((first.body.git as WorkspaceGitState).behind).toBe(7);
    expect((second.body.git as WorkspaceGitState).behind).toBe(7);
  });

  it('holds the throttle window after a fetch that reports no success, without claiming freshness', async () => {
    vi.useFakeTimers();
    const path = uniquePath();
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path }));
    // fetchedAt null is how the module reports "the fetch did not succeed".
    routeMocks.getWorkspaceGitState.mockResolvedValue(gitState({ fetchedAt: null }));

    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'b', tracking: 'a', confirmedAt: 1 });
    const failed = await call('GET', '/api/workspace-registry/ws-main/git');
    routeMocks.knownRemoteHead.mockResolvedValue({ head: 'c', tracking: 'a', confirmedAt: 2 });
    vi.advanceTimersByTime(5_000);
    await call('GET', '/api/workspace-registry/ws-main/git');

    expect((failed.body.git as WorkspaceGitState).fetchedAt).toBeNull();
    const fetching = routeMocks.getWorkspaceGitState.mock.calls.filter((c) => c[1]?.fetch === true);
    expect(fetching).toHaveLength(1);
  });
});

describe('POST /api/workspace-registry/:id/pull (FR-3)', () => {
  it('fast-forwards a main workspace and returns the new state', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.pullWorkspaceFastForward.mockResolvedValue({ ok: true, state: gitState({ behind: 0 }) });

    const response = await call('POST', '/api/workspace-registry/ws-main/pull');

    expect(response.status).toBe(200);
    expect(response.body.git).toMatchObject({ behind: 0 });
    expect((response.body.git as WorkspaceGitState).fetchedAt).toBeTypeOf('number');
  });

  it('rejects an unauthorized mutation before touching git', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(
      new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
    );

    await call('POST', '/api/workspace-registry/ws-main/pull');

    expect(routeMocks.pullWorkspaceFastForward).not.toHaveBeenCalled();
  });

  it('refuses an issue workspace with 409 and points at sync-main', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({
      id: 'ws-issue',
      kind: 'issue',
      issueId: 'PAN-9001',
      path: uniquePath(),
    }));

    const response = await call('POST', '/api/workspace-registry/ws-issue/pull');

    expect(response.status).toBe(409);
    expect(response.body.syncMainUrl).toBe('/api/issues/PAN-9001/sync-main');
    expect(routeMocks.pullWorkspaceFastForward).not.toHaveBeenCalled();
  });

  it('rejects a non-git workspace with 400', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ isGitRepository: false, path: uniquePath() }));

    const response = await call('POST', '/api/workspace-registry/ws-main/pull');

    expect(response.status).toBe(400);
    expect(routeMocks.pullWorkspaceFastForward).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown workspace', async () => {
    routeMocks.getWorkspaceById.mockReturnValue(undefined);

    expect((await call('POST', '/api/workspace-registry/nope/pull')).status).toBe(404);
  });

  it.each([
    ['dirty', 409],
    ['operation-in-progress', 409],
    ['not-fast-forward', 409],
    ['no-upstream', 409],
    ['detached', 409],
    ['error', 500],
  ])('passes the %s refusal through verbatim', async (reason, status) => {
    routeMocks.getWorkspaceById.mockReturnValue(baseWorkspace({ path: uniquePath() }));
    routeMocks.pullWorkspaceFastForward.mockResolvedValue({ ok: false, reason, detail: `because ${reason}` });

    const response = await call('POST', '/api/workspace-registry/ws-main/pull');

    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ reason, error: `because ${reason}` });
  });
});
