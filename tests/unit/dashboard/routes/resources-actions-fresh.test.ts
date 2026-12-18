import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

/**
 * PAN-6438 FR-4: POST /api/resources/actions/preview marks the viewer active
 * and refreshes a stale snapshot before it resolves targets, so
 * `pan resources …` never acts on a held list built while nobody looked.
 */

/** Every full build reads issue titles once, so this counts builds. */
const getIssues = vi.hoisted(() => vi.fn(() => [] as unknown[]));
const getBackendPanes = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));

vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: () => [] }));
vi.mock('../../../../src/lib/tmux.js', () => ({
  listSessionsSync: () => [],
  listPaneValuesSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValues: async () => [],
}));
vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: async () => ({ sessionNames: new Set(), processesByPid: new Map() }),
  getRuntimeCensusSnapshot: () => null,
  panePidsForSession: () => [],
  descendantPidsForSession: () => new Set(),
}));
vi.mock('../../../../src/lib/system-health/cpu-psi.js', () => ({
  readCpuPsi: async () => ({ someAvg10: 0, someAvg60: 0 }),
}));
vi.mock('../../../../src/lib/costs/compute-cost.js', () => ({
  readComputeCostSnapshot: () => ({ totals: { hourlyRunningUsd: 0 } }),
}));
// A collector that never polls: no real `docker` runs.
vi.mock('../../../../src/lib/docker-stats.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/docker-stats.js')>(),
  DockerStatsCollector: class {
    start() { return Effect.void; }
    getStats() { return []; }
    isStale() { return false; }
    hasPolled() { return false; }
    getHistory() { return { timestamps: [], cpuPercent: [], memoryPercent: [] }; }
  },
}));
vi.mock('../../../../src/dashboard/server/services/backend-inventory.js', () => ({
  getBackendPanes,
}));
vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', () => ({
  getAgentCostStatsSnapshot: async () => [],
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/reclaim.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/reclaim.js')>(),
  loadClosedIssueIds: async () => new Set<string>(),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/host-vitals.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/host-vitals.js')>(),
  readHostDiskUsage: async () => ({ usedBytes: 300, freeBytes: 700 }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/history.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/history.js')>(),
  recordResourceHistorySample: () => {},
}));

const { postResourceActionExecuteRoute, postResourceActionPreviewRoute, resetResourceActionDepsForTests, setResourceActionDepsForTests } = await import(
  '../../../../src/dashboard/server/routes/resources/actions.js'
);
const {
  getLatestHeldResources,
  refreshResourcesSnapshot,
  resetResourcesSnapshotForTests,
  RESOURCES_VIEWER_TTL_MS,
} = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');
const { isResourcesViewerActive } = await import('../../../../src/dashboard/server/routes/resources/viewer-activity.js');

async function postPreview(body: unknown): Promise<{ status: number }> {
  return post(postResourceActionPreviewRoute, '/api/resources/actions/preview', body);
}

async function post(
  route: typeof postResourceActionPreviewRoute,
  path: string,
  body: unknown,
): Promise<{ status: number }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://overdeck.localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(route), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  return { status: response.status };
}

/** Records how many full builds had run each time the preview read the held list. */
const buildsAtHeldRead: number[] = [];
const heldAtRead: unknown[] = [];

describe('resource action preview refreshes a stale snapshot (PAN-6438)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    resetResourcesSnapshotForTests();
    getIssues.mockClear();
    getBackendPanes.mockReset();
    getBackendPanes.mockResolvedValue([]);
    buildsAtHeldRead.length = 0;
    heldAtRead.length = 0;
    setResourceActionDepsForTests({
      held: () => {
        const held = getLatestHeldResources();
        buildsAtHeldRead.push(getIssues.mock.calls.length);
        heldAtRead.push(held);
        return held;
      },
    });
  });

  afterEach(() => {
    resetResourceActionDepsForTests();
    resetResourcesSnapshotForTests();
    vi.useRealTimers();
  });

  it('runs one full build before targets resolve when the held snapshot is 20 minutes old', async () => {
    await refreshResourcesSnapshot();
    const staleHeld = getLatestHeldResources();
    vi.setSystemTime(new Date('2026-12-12T12:20:00Z'));

    await postPreview({ items: [{ action: 'agent-stop', target: 'w1:p1' }] });

    expect(getIssues).toHaveBeenCalledTimes(2);
    expect(buildsAtHeldRead).toEqual([2]);
    expect(heldAtRead[0]).not.toBe(staleHeld);
    expect(heldAtRead[0]).toBe(getLatestHeldResources());
  });

  it('starts no build when the last build finished 2 s ago', async () => {
    await refreshResourcesSnapshot();
    vi.setSystemTime(new Date('2026-12-12T12:00:02Z'));

    await postPreview({ items: [{ action: 'agent-stop', target: 'w1:p1' }] });

    expect(getIssues).toHaveBeenCalledTimes(1);
    expect(buildsAtHeldRead).toEqual([1]);
  });

  it('marks the viewer active', async () => {
    await refreshResourcesSnapshot();
    expect(isResourcesViewerActive(RESOURCES_VIEWER_TTL_MS)).toBe(false);

    await postPreview({ items: [{ action: 'agent-stop', target: 'w1:p1' }] });

    expect(isResourcesViewerActive(RESOURCES_VIEWER_TTL_MS)).toBe(true);
  });

  it('refuses the preview with 503, reading no held list, when the stale snapshot cannot be rebuilt', async () => {
    await refreshResourcesSnapshot();
    vi.setSystemTime(new Date('2026-12-12T12:20:00Z'));
    getBackendPanes.mockRejectedValueOnce(new Error('backend down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await postPreview({ items: [{ action: 'agent-stop', target: 'w1:p1' }] });

    expect(response.status).toBe(503);
    expect(buildsAtHeldRead).toEqual([]);
    warn.mockRestore();
  });

  it('execute rebuilds a stale snapshot before it re-checks targets', async () => {
    await refreshResourcesSnapshot();
    vi.setSystemTime(new Date('2026-12-12T12:04:00Z'));

    await post(postResourceActionExecuteRoute, '/api/resources/actions/execute', { confirmToken: 'ra-unknown' });

    expect(getIssues).toHaveBeenCalledTimes(2);
  });
});
