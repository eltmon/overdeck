import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PAN-4311 FR-13, PAN-5847 FR-3: every resources snapshot refresh records one
 * history sample with CPU, memory, swap, disk, agents, containers, CPU PSI and
 * cost per hour. An unreadable metric is recorded as null, never 0.
 */

const recordResourceHistorySample = vi.hoisted(() => vi.fn());
const readComputeCostSnapshot = vi.hoisted(() => vi.fn((_now: number) => ({ totals: { hourlyRunningUsd: 0.5 } })));
/** Per-test changes merged into the host vitals the snapshot builds. */
const vitalsOverride = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: () => [] }));
vi.mock('../../../../src/lib/tmux.js', () => ({
  listSessionsSync: () => [],
  listPaneValuesSync: () => [],
  listSessions: () => Effect.succeed([]),
  listAllPaneRecords: () => Effect.succeed([]), // PAN-6441: the tmux adapter's one list-panes -a
  listPaneValues: async () => [],
}));
vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: async () => ({ sessionNames: new Set(), processesByPid: new Map() }),
  getRuntimeCensusSnapshot: () => null,
  panePidsForSession: () => [],
}));
vi.mock('../../../../src/lib/system-health/cpu-psi.js', () => ({
  readCpuPsi: async () => ({ someAvg10: 12, someAvg60: 40 }),
}));
vi.mock('../../../../src/lib/costs/compute-cost.js', () => ({ readComputeCostSnapshot }));
// A collector that never polls: no real `docker` runs, and its rows stay "not read yet".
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
vi.mock('../../../../src/dashboard/server/routes/resources/host-vitals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/host-vitals.js')>();
  return {
    ...actual,
    buildHostVitalsSnapshot: (...args: Parameters<typeof actual.buildHostVitalsSnapshot>) => {
      const vitals = actual.buildHostVitalsSnapshot(...args);
      const override = vitalsOverride.value;
      return {
        ...vitals,
        cpu: { ...vitals.cpu, percent: 37 },
        mem: {
          ...vitals.mem,
          usedBytes: 16 * 1024 ** 3,
          availableBytes: 48 * 1024 ** 3,
          swapUsedBytes: 1 * 1024 ** 3,
          swapTotalBytes: 8 * 1024 ** 3,
          ...(override['mem'] as object | undefined),
        },
        disk: { ...vitals.disk, usedBytes: 300, freeBytes: 700, ...(override['disk'] as object | undefined) },
        agents: { ...vitals.agents, live: 4, burnUsdPerHour: 1.5 },
        docker: { ...vitals.docker, running: 6, stale: false, ...(override['docker'] as object | undefined) },
      };
    },
  };
});
vi.mock('../../../../src/dashboard/server/routes/resources/history.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/history.js')>(),
  recordResourceHistorySample,
}));

const { refreshResourcesSnapshot, resetResourcesSnapshotForTests } = await import(
  '../../../../src/dashboard/server/routes/resources/snapshot.js'
);
const { resetCurrentDockerStatsReaderForTests, setCurrentDockerStatsReaderForTests } = await import(
  '../../../../src/dashboard/server/routes/resources/shared.js'
);

describe('resources snapshot history wiring (PAN-4311, PAN-5847)', () => {
  beforeEach(() => {
    // Only Date is faked: the refresh does real async I/O.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    recordResourceHistorySample.mockClear();
    readComputeCostSnapshot.mockClear();
    vitalsOverride.value = {};
    resetResourcesSnapshotForTests();
  });

  afterEach(() => {
    resetCurrentDockerStatsReaderForTests();
    resetResourcesSnapshotForTests();
    vi.useRealTimers();
  });

  it('records one sample per refresh with every metric', async () => {
    setCurrentDockerStatsReaderForTests(() => []);

    await refreshResourcesSnapshot();

    expect(recordResourceHistorySample).toHaveBeenCalledTimes(1);
    expect(recordResourceHistorySample).toHaveBeenCalledWith({
      cpuPercent: 37,
      memoryPercent: 25,
      swapPercent: 12.5,
      diskPercent: 30,
      runningAgents: 4,
      dockerContainers: 6,
      psiCpuSomeAvg10: 12,
      psiCpuSomeAvg60: 40,
      costUsdPerHour: 2,
    });
  });

  it('records unknown disk and memory as null, never 0', async () => {
    vitalsOverride.value = {
      disk: { usedBytes: 0, freeBytes: 0 },
      mem: { usedBytes: null, availableBytes: null, swapUsedBytes: null, swapTotalBytes: null },
    };

    await refreshResourcesSnapshot();

    expect(recordResourceHistorySample).toHaveBeenCalledWith(expect.objectContaining({
      memoryPercent: null,
      swapPercent: null,
      diskPercent: null,
    }));
  });

  it('reads the compute cost once for two refreshes 3 s apart', async () => {
    await refreshResourcesSnapshot();
    vi.setSystemTime(new Date('2026-12-03T12:00:03Z'));
    await refreshResourcesSnapshot();

    expect(readComputeCostSnapshot).toHaveBeenCalledTimes(1);
    expect(recordResourceHistorySample).toHaveBeenCalledTimes(2);
    const costs = recordResourceHistorySample.mock.calls.map(([sample]) => (sample as { costUsdPerHour: number }).costUsdPerHour);
    expect(costs).toEqual([2, 2]);

    vi.setSystemTime(new Date('2026-12-03T12:01:00Z'));
    await refreshResourcesSnapshot();
    expect(readComputeCostSnapshot).toHaveBeenCalledTimes(2);
  });

  it('records cost as null when the compute cost is unreadable', async () => {
    readComputeCostSnapshot.mockImplementationOnce(() => { throw new Error('bad config'); });

    await refreshResourcesSnapshot();

    expect(recordResourceHistorySample).toHaveBeenCalledWith(expect.objectContaining({ costUsdPerHour: null }));
  });

  it('records containers as null until Docker stats have been read, and while they are stale', async () => {
    await refreshResourcesSnapshot();
    expect(recordResourceHistorySample).toHaveBeenLastCalledWith(expect.objectContaining({ dockerContainers: null }));

    setCurrentDockerStatsReaderForTests(() => []);
    vitalsOverride.value = { docker: { stale: true } };
    await refreshResourcesSnapshot();
    expect(recordResourceHistorySample).toHaveBeenLastCalledWith(expect.objectContaining({ dockerContainers: null }));
  });
});
