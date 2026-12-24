import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { BackendPane } from '@overdeck/contracts';

import { eventually } from '../../../helpers/eventually.js';

/**
 * PAN-6438 FR-2: the Resources snapshot service runs a full build every 3 s
 * only while someone views /api/resources. With no viewer it records one
 * light history sample every 30 s and never assembles or serializes the
 * payload.
 */

const recordResourceHistorySample = vi.hoisted(() => vi.fn());
/** Every full build reads issue titles once; the light tick never does. */
const getIssues = vi.hoisted(() => vi.fn(() => [] as unknown[]));
const loadClosedIssueIds = vi.hoisted(() => vi.fn(async (_ids: string[]) => new Set<string>()));
const getRunawaySnapshot = vi.hoisted(() => vi.fn((): unknown => null));
const notifyDiskBreakdownViewerActive = vi.hoisted(() => vi.fn());
/** Read once per tick, light or full. */
const readHostDiskUsage = vi.hoisted(() => vi.fn(async () => ({ usedBytes: 300, freeBytes: 700 })));
const getBackendPanes = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
/** PAN-6484: the idle light tick must never census, and must cost-read only when agent panes exist. */
const getRuntimeCensus = vi.hoisted(() => vi.fn(async () => ({ sessionNames: new Set(), processesByPid: new Map() })));
const getAgentCostStatsSnapshot = vi.hoisted(() => vi.fn(async (_agentIds: string[]): Promise<Array<[string, unknown]>> => []));

vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: () => [] }));
vi.mock('../../../../src/lib/tmux.js', () => ({
  listSessionsSync: () => [],
  listPaneValuesSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValues: async () => [],
}));
vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus,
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
vi.mock('../../../../src/lib/cloister/runaway-process-patrol.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/cloister/runaway-process-patrol.js')>(),
  getRunawaySnapshot,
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
  getAgentCostStatsSnapshot,
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/paid-resources.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/paid-resources.js')>(),
  startPaidResourcesCollector: () => {},
  stopPaidResourcesCollector: () => {},
}));
vi.mock('../../../../src/dashboard/server/routes/resources/disk-breakdown-service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/disk-breakdown-service.js')>(),
  notifyDiskBreakdownViewerActive,
}));
vi.mock('../../../../src/dashboard/server/routes/resources/reclaim.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/reclaim.js')>(),
  loadClosedIssueIds,
}));
vi.mock('../../../../src/dashboard/server/routes/resources/host-vitals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/host-vitals.js')>();
  return {
    ...actual,
    readHostDiskUsage,
    // A known CPU percent, so every tick records a sample.
    buildHostVitalsSnapshot: (...args: Parameters<typeof actual.buildHostVitalsSnapshot>) => {
      const vitals = actual.buildHostVitalsSnapshot(...args);
      return { ...vitals, cpu: { ...vitals.cpu, percent: 20 } };
    },
  };
});
vi.mock('../../../../src/dashboard/server/routes/resources/history.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/history.js')>(),
  recordResourceHistorySample,
  startResourceHistory: async () => {},
}));

const {
  getResourcesResponseEffect,
  getResourcesSnapshotEffect,
  noteResourcesViewer,
  refreshResourcesSnapshot,
  resetResourcesSnapshotForTests,
  RESOURCES_IDLE_INTERVAL_MS,
  RESOURCES_READ_DEADLINE_MS,
  RESOURCES_SNAPSHOT_INTERVAL_MS,
  RESOURCES_VIEWER_TTL_MS,
  settleResourcesSnapshotForTests,
  startResourcesSnapshotService,
  stopResourcesSnapshotService,
  buildResourcesPayloadEffect,
  recordIdleResourcesSample,
} = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');
const { resetHostProcessRetention } = await import('../../../../src/dashboard/server/routes/resources/host-processes.js');

/** GET /api/resources through the route's effect: status and parsed body. */
async function getResources(): Promise<{ status: number; body: { updatedAt?: string; error?: string } }> {
  const response = await Effect.runPromise(getResourcesSnapshotEffect());
  const raw = response.body as { body: Uint8Array } | null;
  return { status: response.status, body: JSON.parse(raw?.body ? new TextDecoder().decode(raw.body) : '{}') };
}

/** Advance fake time, then wait for the tick it started (the tick does real async work). */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settleResourcesSnapshotForTests();
}

describe('resources snapshot viewer cadence (PAN-6438)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    resetResourcesSnapshotForTests();
    resetHostProcessRetention();
    recordResourceHistorySample.mockClear();
    getIssues.mockClear();
    loadClosedIssueIds.mockClear();
    getRunawaySnapshot.mockReset();
    getRunawaySnapshot.mockReturnValue(null);
    notifyDiskBreakdownViewerActive.mockClear();
    getBackendPanes.mockReset();
    getBackendPanes.mockResolvedValue([]);
    readHostDiskUsage.mockReset();
    readHostDiskUsage.mockResolvedValue({ usedBytes: 300, freeBytes: 700 });
    getRuntimeCensus.mockClear();
    getAgentCostStatsSnapshot.mockReset();
    getAgentCostStatsSnapshot.mockResolvedValue([]);
  });

  afterEach(() => {
    resetResourcesSnapshotForTests();
    resetHostProcessRetention();
    vi.useRealTimers();
  });

  it('with no viewer, startup and every 30 s run a light tick: one history sample each and no full build', async () => {
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(1);

    await advance(RESOURCES_IDLE_INTERVAL_MS);
    await advance(RESOURCES_IDLE_INTERVAL_MS);
    await advance(RESOURCES_IDLE_INTERVAL_MS);

    // Startup plus one sample per 30 s over 90 s.
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(4);
    expect(getIssues).not.toHaveBeenCalled();
    expect(loadClosedIssueIds).not.toHaveBeenCalled();
  });

  it('after noteResourcesViewer(), the loop runs a full build every 3 s', async () => {
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();
    expect(getIssues).not.toHaveBeenCalled();

    noteResourcesViewer();
    await advance(RESOURCES_SNAPSHOT_INTERVAL_MS);
    await advance(RESOURCES_SNAPSHOT_INTERVAL_MS);
    await advance(RESOURCES_SNAPSHOT_INTERVAL_MS);

    expect(getIssues).toHaveBeenCalledTimes(3);
  });

  it('a container-stats read is no viewer: no build, and the loop stays on 30 s light ticks (PAN-7176)', async () => {
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();

    for (let read = 0; read < 4; read += 1) {
      const response = await Effect.runPromise(getResourcesResponseEffect('containers'));
      expect(response.status).toBe(200);
      expect(JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body))).toEqual({ containers: [] });
      await advance(RESOURCES_IDLE_INTERVAL_MS);
    }

    expect(getIssues).not.toHaveBeenCalled();
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(5);
    // The page's own read still builds.
    await Effect.runPromise(getResourcesResponseEffect(null));
    expect(getIssues).toHaveBeenCalledTimes(1);
  });

  it('the loop stays on 3 s while viewers arrive every 30 s, and returns to 30 s light ticks 90 s after the last viewer', async () => {
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();

    // Viewers every 30 s for two minutes: 40 full builds, one every 3 s.
    noteResourcesViewer();
    for (let viewer = 0; viewer < 4; viewer += 1) {
      for (let step = 0; step < 10; step += 1) await advance(RESOURCES_SNAPSHOT_INTERVAL_MS);
      if (viewer < 3) noteResourcesViewer();
    }
    expect(getIssues).toHaveBeenCalledTimes(40);

    // The last viewer came at 90 s (now 120 s). Builds continue until the
    // tick at 180 s, which finds the viewer exactly 90 s old and runs light.
    const lastViewerAt = Date.now() - 30_000;
    while (Date.now() < lastViewerAt + RESOURCES_VIEWER_TTL_MS) await advance(RESOURCES_SNAPSHOT_INTERVAL_MS);
    expect(getIssues).toHaveBeenCalledTimes(40 + 19);

    // Back on the idle cadence: the next sample comes 30 s later, with no build.
    recordResourceHistorySample.mockClear();
    await advance(RESOURCES_IDLE_INTERVAL_MS - 1);
    expect(recordResourceHistorySample).not.toHaveBeenCalled();
    await advance(1);
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(1);
    expect(getIssues).toHaveBeenCalledTimes(40 + 19);
  });

  it('a tick that outlives a stop/start schedules nothing, so ticks never overlap', async () => {
    const pending: Array<(panes: unknown[]) => void> = [];
    getBackendPanes.mockImplementation(() => new Promise<unknown[]>((resolve) => { pending.push(resolve); }));
    startResourcesSnapshotService();
    stopResourcesSnapshotService();
    startResourcesSnapshotService();
    await vi.waitFor(() => expect(getBackendPanes).toHaveBeenCalledTimes(2));

    // The first run's tick settles while the second run's tick still waits.
    pending[0]!([]);
    await vi.advanceTimersByTimeAsync(RESOURCES_IDLE_INTERVAL_MS * 2);
    expect(getBackendPanes).toHaveBeenCalledTimes(2);

    // The second run's tick settles and schedules the next one, 30 s later.
    getBackendPanes.mockResolvedValue([]);
    pending[1]!([]);
    await settleResourcesSnapshotForTests();
    await advance(RESOURCES_IDLE_INTERVAL_MS);
    expect(getBackendPanes).toHaveBeenCalledTimes(3);
  });

  it('idle ticks go on when the cost job and statfs hang, with one statfs outstanding (PAN-7055)', async () => {
    getBackendPanes.mockResolvedValue([{ id: 'w1:p1', agentId: 'agent-pan-1', role: 'work', state: 'working', issue: 'PAN-1', harness: 'claude-code', model: 'm' }]);
    getAgentCostStatsSnapshot.mockImplementation(() => new Promise(() => {}));
    readHostDiskUsage.mockImplementation(() => new Promise(() => {}));

    startResourcesSnapshotService();
    await eventually(() => expect(recordResourceHistorySample).toHaveBeenCalledTimes(1), { intervalMs: RESOURCES_READ_DEADLINE_MS });
    await eventually(() => expect(recordResourceHistorySample).toHaveBeenCalledTimes(2), { intervalMs: RESOURCES_READ_DEADLINE_MS });

    expect(recordResourceHistorySample).toHaveBeenLastCalledWith(expect.objectContaining({
      cpuPercent: 20, runningAgents: 1, diskPercent: null, costUsdPerHour: null,
    }));
    expect(readHostDiskUsage).toHaveBeenCalledTimes(1);
  });

  it('an idle light tick feeds the host-process burst retention', async () => {
    getRunawaySnapshot.mockReturnValue({
      records: [{ pid: 4242, ppid: 1, command: 'mvn package', cpuPercent: 85, memoryBytes: 1024 ** 3 }],
      agentSessions: [],
      coreServicePids: [],
    });
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();
    expect(getIssues).not.toHaveBeenCalled();

    // The burst ended before anyone looked.
    getRunawaySnapshot.mockReturnValue({ records: [], agentSessions: [], coreServicePids: [] });
    await advance(60_000);

    const payload = await Effect.runPromise(buildResourcesPayloadEffect());
    const row = payload.hostProcesses.find((process) => process.family === 'mvn');
    expect(row).toMatchObject({ peakCpuPercent: 85, cpuPercent: 0 });
    expect(row?.retainedUntil).toBeDefined();
  });

  it('a full refresh still records exactly one history sample', async () => {
    await refreshResourcesSnapshot();
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(1);
    expect(getIssues).toHaveBeenCalledTimes(1);
  });

  describe('GET /api/resources (FR-3)', () => {
    it('GET with no cached snapshot awaits one full build and serves it (no 503)', async () => {
      const response = await getResources();

      expect(response.status).toBe(200);
      expect(response.body.updatedAt).toBe('2026-12-12T12:00:00.000Z');
      expect(getIssues).toHaveBeenCalledTimes(1);
    });

    it('GET within 15 s of the last build serves the cache without starting a build', async () => {
      await refreshResourcesSnapshot();
      vi.setSystemTime(new Date('2026-12-12T12:00:05Z'));

      const response = await getResources();

      expect(response.status).toBe(200);
      expect(response.body.updatedAt).toBe('2026-12-12T12:00:00.000Z');
      expect(getIssues).toHaveBeenCalledTimes(1);
    });

    it('GET when the last build is 15 s or older starts one build and serves the new snapshot', async () => {
      await refreshResourcesSnapshot();
      vi.setSystemTime(new Date('2026-12-12T12:00:15Z'));

      const response = await getResources();

      expect(response.status).toBe(200);
      expect(response.body.updatedAt).toBe('2026-12-12T12:00:15.000Z');
      expect(getIssues).toHaveBeenCalledTimes(2);
    });

    it('GET serves the previous snapshot when the refresh fails', async () => {
      await refreshResourcesSnapshot();
      vi.setSystemTime(new Date('2026-12-12T12:20:00Z'));
      getBackendPanes.mockRejectedValueOnce(new Error('backend down'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await getResources();

      expect(response.status).toBe(200);
      expect(response.body.updatedAt).toBe('2026-12-12T12:00:00.000Z');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('viewer refresh failed'), 'backend down');
      warn.mockRestore();
    });
  });

  it('snapshot noteResourcesViewer wakes the collector only on the idle→active transition', () => {
    const t = Date.now();
    // Never viewed: the disk collector is idle, so the first viewer wakes it.
    noteResourcesViewer(t);
    expect(notifyDiskBreakdownViewerActive).toHaveBeenCalledTimes(1);

    // Viewed a minute ago: still active, no wake.
    noteResourcesViewer(t + 60_000);
    expect(notifyDiskBreakdownViewerActive).toHaveBeenCalledTimes(1);

    // Idle for more than 5 minutes: the next viewer wakes it once.
    noteResourcesViewer(t + 60_000 + 5 * 60_000 + 1);
    expect(notifyDiskBreakdownViewerActive).toHaveBeenCalledTimes(2);
  });

  describe('idle light tick agent stats (PAN-6484)', () => {
    const livePane: BackendPane = {
      id: 'w1:p1',
      agentId: 'agent-pan-1',
      issue: 'PAN-1',
      role: 'work',
      harness: 'claude-code',
      model: 'claude-opus-5',
      state: 'working',
      terminalId: 'term-w1p1',
    };

    it('idle light tick with a live agent pane records burnUsdPerHour without a runtime census', async () => {
      getBackendPanes.mockResolvedValue([livePane]);
      getAgentCostStatsSnapshot.mockResolvedValue([
        ['agent-pan-1', { burnUsdPerHour: 1.5, hypotheticalUsdPerHour: 0, totalUsd: 3 }],
      ]);

      await recordIdleResourcesSample();

      expect(getRuntimeCensus).not.toHaveBeenCalled();
      expect(getAgentCostStatsSnapshot).toHaveBeenCalledTimes(1);
      expect(getAgentCostStatsSnapshot).toHaveBeenCalledWith(['agent-pan-1']);
      expect(recordResourceHistorySample).toHaveBeenCalledTimes(1);
      const sample = recordResourceHistorySample.mock.calls[0]![0] as { costUsdPerHour: number | null };
      expect(sample.costUsdPerHour).toBe(1.5);
    });

    it('idle light tick with no live agent panes never reads agent cost', async () => {
      getBackendPanes.mockResolvedValue([]);

      await recordIdleResourcesSample();

      expect(getAgentCostStatsSnapshot).not.toHaveBeenCalled();
      expect(getRuntimeCensus).not.toHaveBeenCalled();
    });

    it('full build keeps its agent rows', async () => {
      getBackendPanes.mockResolvedValue([livePane]);

      const payload = await Effect.runPromise(buildResourcesPayloadEffect());

      const row = payload.agents.find((agent) => agent.id === 'w1:p1');
      expect(row).toBeDefined();
      expect(row?.resourceStats).toMatchObject({ id: 'w1:p1', agentId: 'agent-pan-1' });
    });
  });
});
