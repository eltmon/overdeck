import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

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
  getBackendPanes: async () => [],
}));
vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', () => ({
  getAgentCostStatsSnapshot: async () => [],
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/paid-resources.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/paid-resources.js')>(),
  startPaidResourcesCollector: () => {},
  stopPaidResourcesCollector: () => {},
}));
vi.mock('../../../../src/dashboard/server/routes/resources/reclaim.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/reclaim.js')>(),
  loadClosedIssueIds,
}));
vi.mock('../../../../src/dashboard/server/routes/resources/host-vitals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/host-vitals.js')>();
  return {
    ...actual,
    readHostDiskUsage: async () => ({ usedBytes: 300, freeBytes: 700 }),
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
  noteResourcesViewer,
  refreshResourcesSnapshot,
  resetResourcesSnapshotForTests,
  RESOURCES_IDLE_INTERVAL_MS,
  RESOURCES_SNAPSHOT_INTERVAL_MS,
  RESOURCES_VIEWER_TTL_MS,
  settleResourcesSnapshotForTests,
  startResourcesSnapshotService,
  buildResourcesPayloadEffect,
} = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');
const { resetHostProcessRetention } = await import('../../../../src/dashboard/server/routes/resources/host-processes.js');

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
});
