import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * PAN-5839: the Resources snapshot reported Disk 0 B and Docker 0/0 because
 * nothing passed disk usage in and nothing started the Docker collector.
 * This file never calls getDockerStatsCollector() itself: the snapshot
 * service must start the collector on its own.
 */

// The real ContainerStats shape the collector produces, labels from `docker ps` included.
const containers = vi.hoisted(() => ['api', 'db'].map((service, index) => ({
  id: `c${index}`,
  name: `feature-pan-1-${service}-1`,
  cpuPercent: 1,
  memoryUsage: 100 * 1024 ** 2,
  memoryLimit: 2 * 1024 ** 3,
  memoryPercent: 4.88,
  networkIn: 1000,
  networkOut: 2000,
  status: 'running',
  labels: { 'com.docker.compose.project': 'feature-pan-1', 'com.docker.compose.service': service },
})));
const dockerStale = vi.hoisted(() => vi.fn(() => false));
const readHostDiskUsage = vi.hoisted(() => vi.fn(async () => ({ usedBytes: 770 * 1024 ** 3, freeBytes: 20 * 1024 ** 3 })));

vi.mock('../../../../src/lib/docker-stats.js', () => ({
  DockerStatsCollector: class {
    start() {
      return Effect.void;
    }

    getStats() {
      return containers;
    }

    isStale() {
      return dockerStale();
    }

    getHistory() {
      return { timestamps: [], cpuPercent: [], memoryPercent: [] };
    }
  },
}));
vi.mock('../../../../src/dashboard/server/services/backend-inventory.js', () => ({
  getBackendPanes: async () => [],
}));
vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', () => ({
  getAgentCostStatsSnapshot: async () => [],
}));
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
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [] }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/paid-resources.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/paid-resources.js')>(),
  startPaidResourcesCollector: () => {},
  stopPaidResourcesCollector: () => {},
}));
vi.mock('../../../../src/lib/system-health/cpu-psi.js', () => ({
  readCpuPsi: async () => ({ someAvg10: 0, someAvg60: 0 }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/host-vitals.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/host-vitals.js')>(),
  readHostDiskUsage,
}));

const {
  getResourcesSnapshotEffect,
  refreshResourcesSnapshot,
  settleResourcesSnapshotForTests,
  startResourcesSnapshotService,
  stopResourcesSnapshotService,
} = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');

async function readSnapshot(): Promise<{ hostVitals: { disk: { usedBytes: number; freeBytes: number }; docker: { containers: number; running: number; stacks: number } }; containers: unknown[]; stacks: unknown[] }> {
  const response = await Effect.runPromise(getResourcesSnapshotEffect());
  const raw = response.body as { body: Uint8Array } | null;
  return JSON.parse(raw?.body ? new TextDecoder().decode(raw.body) : '{}');
}

describe('resources snapshot disk and Docker (PAN-5839)', () => {
  afterEach(() => {
    stopResourcesSnapshotService();
  });

  it('reports real disk usage and the running containers without another module starting the collector', async () => {
    startResourcesSnapshotService();
    await refreshResourcesSnapshot();

    const snapshot = await readSnapshot();
    expect(readHostDiskUsage).toHaveBeenCalled();
    expect(snapshot.hostVitals.disk.usedBytes).toBe(770 * 1024 ** 3);
    expect(snapshot.hostVitals.disk.freeBytes).toBe(20 * 1024 ** 3);
    expect(snapshot.containers).toHaveLength(2);
    expect(snapshot.hostVitals.docker).toMatchObject({ containers: 2, running: 2, stacks: 1 });
    expect(snapshot.stacks).toHaveLength(1);
  });

  it('leaves disk at zero for the tick when statfs fails, without failing the snapshot', async () => {
    startResourcesSnapshotService();
    await settleResourcesSnapshotForTests();
    readHostDiskUsage.mockRejectedValueOnce(new Error('EACCES'));
    await refreshResourcesSnapshot();

    const snapshot = await readSnapshot();
    expect(snapshot.hostVitals.disk.usedBytes).toBe(0);
    expect(snapshot.hostVitals.docker.containers).toBe(2);
  });

  it('marks Docker stale when the collector\'s last poll failed', async () => {
    dockerStale.mockReturnValue(true);
    try {
      startResourcesSnapshotService();
      await refreshResourcesSnapshot();

      const snapshot = await readSnapshot() as { hostVitals: { docker: { stale: boolean } } };
      expect(snapshot.hostVitals.docker.stale).toBe(true);
    } finally {
      dockerStale.mockReturnValue(false);
    }
  });
});
