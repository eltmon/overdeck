import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiskMeasurer, DockerRead, WorktreeRecord } from '../../../../src/lib/disk-breakdown/measure.js';
import type { MeasuredSource } from '../../../../src/lib/disk-breakdown/build.js';
import {
  getLatestDiskBreakdown,
  requestDiskBreakdownResample,
  resetDiskBreakdownForTests,
  settleDiskBreakdownForTests,
  startDiskBreakdownCollector,
  type DiskBreakdownCollectorDeps,
} from '../../../../src/dashboard/server/routes/resources/disk-breakdown-service.js';

/**
 * PAN-5846 WI-5: the disk breakdown collector — per-source cadences (D5),
 * the 2-wide du limit (NFR-2), stale-on-failure (D6) and resample (D15).
 * Fake timers and a fake measurer: no command runs, no real path is read.
 */

const MINUTE = 60_000;
const OVERDECK_HOME = '/home/u/.overdeck';

function dockerSource(id: string, bytes: number, candidateAction: MeasuredSource['candidateAction'] = null): MeasuredSource {
  return { id, kind: 'docker', label: id, path: null, bytes, newestChange: null, measuredAt: new Date().toISOString(), stale: false, count: 1, candidateAction };
}

interface Harness {
  deps: DiskBreakdownCollectorDeps;
  calls: { docker: number; worktree: string[]; dir: string[] };
  dockerFails: { value: boolean };
  du: { inFlight: number; max: number; delayMs: number };
}

function harness(worktrees: WorktreeRecord[]): Harness {
  const calls = { docker: 0, worktree: [] as string[], dir: [] as string[] };
  const dockerFails = { value: false };
  const du = { inFlight: 0, max: 0, delayMs: 0 };

  async function duWork<T>(result: T): Promise<T> {
    du.inFlight += 1;
    du.max = Math.max(du.max, du.inFlight);
    if (du.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, du.delayMs));
    du.inFlight -= 1;
    return result;
  }

  const measurer: DiskMeasurer = {
    readFilesystem: async (path) => ({
      path, mount: '/', totalBytes: 1000e9, usedBytes: 900e9, freeBytes: 100e9, usedPercent: 90, measuredAt: new Date().toISOString(),
    }),
    measureDir: async (path) => {
      calls.dir.push(path);
      return duWork({ bytes: 1e9, newestChange: null });
    },
    measureWorktree: async (path) => {
      calls.worktree.push(path);
      return duWork({ bytes: 2e9, newestChange: null, nodeModulesBytes: 1e9, venvBytes: null, venvNewestChange: null });
    },
    listWorktrees: async () => worktrees,
    readDocker: async (): Promise<DockerRead> => {
      calls.docker += 1;
      if (dockerFails.value) throw new Error('Cannot connect to the Docker daemon');
      return {
        serverMajor: 29,
        rootDir: '/var/lib/docker',
        sources: [dockerSource('docker:volumes-anonymous', 43e9, 'reclaim-docker-volumes'), dockerSource('docker:images-in-use', 5e9)],
      };
    },
    measureUnshared: async () => 0.4e9,
    probeTool: async () => true,
    sameDevice: async () => true,
    realPath: async (path) => path,
    duSupportsTime: () => true,
  };

  return {
    calls,
    dockerFails,
    du,
    deps: {
      measurer,
      home: () => '/home/u',
      env: () => ({}),
      overdeckHome: () => OVERDECK_HOME,
      listProjects: async () => [{ key: 'overdeck', path: '/home/u/Projects/overdeck' }],
      loadClosedIssueIds: async () => new Set(['PAN-1']),
      now: () => new Date(),
      warn: () => undefined,
    },
  };
}

const WORKTREES: WorktreeRecord[] = [
  { path: '/home/u/Projects/overdeck/workspaces/feature-pan-1', branch: null, issueId: 'PAN-1' },
  { path: '/home/u/Projects/overdeck/workspaces/feature-pan-2', branch: null, issueId: 'PAN-2' },
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T12:00:00.000Z'));
});

afterEach(() => {
  resetDiskBreakdownForTests();
  vi.useRealTimers();
});

describe('disk breakdown collector', () => {
  it('publishes the filesystem and one entry per measured source after the first tick', async () => {
    const h = harness(WORKTREES);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    const snapshot = getLatestDiskBreakdown();
    expect(snapshot?.filesystem).toMatchObject({ mount: '/', usedBytes: 900e9 });
    const ids = snapshot?.entries.map((entry) => entry.id) ?? [];
    expect(ids).toEqual(expect.arrayContaining([
      'workspace:/home/u/Projects/overdeck/workspaces/feature-pan-1',
      'workspace:/home/u/Projects/overdeck/workspaces/feature-pan-2',
      'docker:volumes-anonymous',
      'docker:images-in-use',
      'cache:bun',
      'overdeck:logs',
      'protected:claude-projects',
      'protected:pan:overdeck',
    ]));
    expect(new Set(ids).size).toBe(ids.length);
    // One worktree, one Docker read, one du per defined source.
    expect(h.calls.worktree).toHaveLength(2);
    expect(h.calls.docker).toBe(1);
    expect(snapshot?.entries.find((entry) => entry.id === 'protected:claude-projects')).toMatchObject({ protected: true, actionId: null });
    expect(snapshot?.entries.find((entry) => entry.id === 'cache:bun')).toMatchObject({ actionId: 'reclaim-cache-bun', reclaimBytes: 0.4e9 });
    expect(snapshot?.entries.find((entry) => entry.id === 'workspace:/home/u/Projects/overdeck/workspaces/feature-pan-1'))
      .toMatchObject({ label: 'PAN-1 workspace', closedIssue: true, nodeModulesBytes: 1e9 });
  });

  it('re-reads Docker at 5 minutes without the worktrees, and the worktrees at 15 minutes', async () => {
    const h = harness(WORKTREES);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    const dirCallsAfterFirst = h.calls.dir.length;

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(1);

    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(2);
    expect(h.calls.worktree).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(4);
    expect(h.calls.worktree).toHaveLength(4);
    // Caches, Overdeck data and protected roots wait for their 30/60-minute cadence.
    expect(h.calls.dir).toHaveLength(dirCallsAfterFirst);
  });

  it('runs at most 2 du calls at once when 6 worktrees are due', async () => {
    const six = Array.from({ length: 6 }, (_, index): WorktreeRecord => ({ path: `/w/feature-pan-${index + 1}`, branch: null, issueId: `PAN-${index + 1}` }));
    const h = harness(six);
    h.du.delayMs = 1000;
    startDiskBreakdownCollector(h.deps);
    await vi.advanceTimersByTimeAsync(30_000);
    await settleDiskBreakdownForTests();

    expect(h.calls.worktree).toHaveLength(6);
    expect(h.du.max).toBe(2);
  });

  it('keeps the last Docker entries stale, with no prune, when a later Docker read fails', async () => {
    const h = harness([]);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    expect(getLatestDiskBreakdown()?.entries.find((entry) => entry.id === 'docker:volumes-anonymous')?.actionId).toBe('reclaim-docker-volumes');

    h.dockerFails.value = true;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await settleDiskBreakdownForTests();

    const snapshot = getLatestDiskBreakdown();
    const docker = snapshot?.entries.filter((entry) => entry.kind === 'docker') ?? [];
    expect(docker.map((entry) => [entry.id, entry.bytes, entry.stale])).toEqual([
      ['docker:volumes-anonymous', 43e9, true],
      ['docker:images-in-use', 5e9, true],
    ]);
    expect(docker.every((entry) => entry.actionId === null)).toBe(true);
    expect(snapshot?.collectors.docker).toMatchObject({ ok: false, error: 'Cannot connect to the Docker daemon' });
  });

  it('re-reads Docker before the 5-minute mark when a resample names a Docker entry', async () => {
    const h = harness([]);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(1);

    requestDiskBreakdownResample(['docker:volumes-anonymous']);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(2);
  });

  it('maps a venv: resample to its worktree', async () => {
    const h = harness(WORKTREES);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    requestDiskBreakdownResample(['venv:/home/u/Projects/overdeck/workspaces/feature-pan-1/.venv']);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-1'))).toHaveLength(2);
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-2'))).toHaveLength(1);
  });

  it('never overlaps ticks: a resample during a running tick runs after it', async () => {
    const h = harness(WORKTREES);
    // Only the two worktrees are on the measured filesystem, so each tick's du work is two 90 s calls.
    h.deps.measurer.sameDevice = async (path) => path.includes('/workspaces/');
    h.du.delayMs = 90_000;
    startDiskBreakdownCollector(h.deps);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.du.inFlight).toBe(2);

    // The resample and the 60 s interval both arrive while the first tick still waits on du.
    requestDiskBreakdownResample(['docker:volumes-anonymous']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls.docker).toBe(1);
    expect(h.calls.worktree).toHaveLength(2);

    // The first tick ends at 90 s; exactly one queued tick follows and reads Docker again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls.docker).toBe(2);
    expect(h.calls.worktree).toHaveLength(2);
    expect(h.du.max).toBe(2);
  });

  it('is idempotent and publishes nothing before it starts', async () => {
    expect(getLatestDiskBreakdown()).toBeNull();
    const h = harness([]);
    const stop = startDiskBreakdownCollector(h.deps);
    expect(startDiskBreakdownCollector(h.deps)).toBe(stop);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(1);
  });
});
