import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6438 FR-12: the collector's default closed-issue read is reclaim's cache-first door.
const reclaimLoadClosedIssueIds = vi.hoisted(() => vi.fn(async (_ids: Iterable<string>): Promise<ReadonlySet<string>> => new Set<string>()));
vi.mock('../../../../src/dashboard/server/routes/resources/reclaim.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/reclaim.js')>(),
  loadClosedIssueIds: reclaimLoadClosedIssueIds,
}));

import type { DiskMeasurer, DockerRead, WorktreeRecord } from '../../../../src/lib/disk-breakdown/measure.js';
import type { MeasuredSource } from '../../../../src/lib/disk-breakdown/build.js';
import { DISK_CADENCE_MS } from '../../../../src/lib/disk-breakdown/sources.js';
import {
  defaultDiskBreakdownCollectorDeps,
  DISK_DU_CONCURRENCY,
  DISK_WORKTREE_MAX_PER_TICK,
  getLatestDiskBreakdown,
  isDiskClosedStateFresh,
  nextWorktreeSlot,
  notifyDiskBreakdownViewerActive,
  requestDiskBreakdownResample,
  resetDiskBreakdownForTests,
  settleDiskBreakdownForTests,
  startDiskBreakdownCollector,
  type DiskBreakdownCollectorDeps,
} from '../../../../src/dashboard/server/routes/resources/disk-breakdown-service.js';

/**
 * PAN-5846 WI-5: the disk breakdown collector — per-source cadences (D5),
 * the 1-wide du limit (NFR-2, PAN-6438), stale-on-failure (D6) and resample (D15).
 * Fake timers and a fake measurer: no command runs, no real path is read.
 */

const MINUTE = 60_000;
const OVERDECK_HOME = '/home/u/.overdeck';

function dockerSource(id: string, bytes: number, candidateAction: MeasuredSource['candidateAction'] = null): MeasuredSource {
  return { id, kind: 'docker', label: id, path: null, bytes, newestChange: null, measuredAt: new Date().toISOString(), stale: false, count: 1, candidateAction };
}

interface Harness {
  deps: DiskBreakdownCollectorDeps;
  calls: { docker: number; worktree: string[]; dir: string[]; listing: number };
  dockerFails: { value: boolean };
  du: { inFlight: number; max: number; delayMs: number };
}

function harness(worktrees: WorktreeRecord[]): Harness {
  const calls = { docker: 0, worktree: [] as string[], dir: [] as string[], listing: 0 };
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
    listWorktrees: async () => {
      calls.listing += 1;
      return worktrees;
    },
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

describe('du throttle (PAN-6438 D13)', () => {
  it('runs one du at a time and measures each worktree every 30 minutes', () => {
    expect(DISK_DU_CONCURRENCY).toBe(1);
    expect(DISK_CADENCE_MS.worktree).toBe(30 * MINUTE);
  });
});

describe('default collector deps (PAN-6438)', () => {
  it('defaultDiskBreakdownCollectorDeps().loadClosedIssueIds delegates to reclaim\'s loadClosedIssueIds', async () => {
    reclaimLoadClosedIssueIds.mockResolvedValueOnce(new Set(['PAN-2']));

    const closed = await defaultDiskBreakdownCollectorDeps().loadClosedIssueIds(['PAN-2']);

    expect([...closed]).toEqual(['PAN-2']);
    expect(reclaimLoadClosedIssueIds).toHaveBeenCalledWith(['PAN-2']);
  });
});

describe('closed-state freshness (PAN-6438 FR-14)', () => {
  it('isDiskClosedStateFresh returns false before the first closed-state read and true right after it', async () => {
    expect(isDiskClosedStateFresh()).toBe(false);
    const viewer = { active: true };
    const h = harness(WORKTREES);
    h.deps.isViewerActive = () => viewer.active;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    expect(isDiskClosedStateFresh()).toBe(true);

    // Idle ticks re-read nothing, so the answers age out after 10 minutes.
    viewer.active = false;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(isDiskClosedStateFresh()).toBe(false);
  });

  it('isDiskClosedStateFresh stays false when the closed-state read fails', async () => {
    const h = harness(WORKTREES);
    h.deps.loadClosedIssueIds = async () => { throw new Error('forge down'); };
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    expect(isDiskClosedStateFresh()).toBe(false);
  });
});

describe('disk collector viewer gate (PAN-6438)', () => {
  it('with isViewerActive false, ticks read filesystem totals and make no du, Docker or listing calls', async () => {
    const h = harness(WORKTREES);
    h.deps.isViewerActive = () => false;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await settleDiskBreakdownForTests();

    expect(h.calls).toEqual({ docker: 0, worktree: [], dir: [], listing: 0 });
    const snapshot = getLatestDiskBreakdown();
    expect(snapshot?.filesystem).toMatchObject({ mount: '/', usedBytes: 900e9, measuredAt: new Date().toISOString() });
    expect(snapshot?.entries).toEqual([]);
  });

  it('notifyDiskBreakdownViewerActive after idle starts a tick that measures every overdue source once', async () => {
    const viewer = { active: true };
    const h = harness(WORKTREES);
    h.deps.isViewerActive = () => viewer.active;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    // 40 idle minutes: Docker, both worktrees, caches, Overdeck data and the listing all fall due.
    viewer.active = false;
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    await settleDiskBreakdownForTests();
    const before = { docker: h.calls.docker, worktree: h.calls.worktree.length, dir: h.calls.dir.length, listing: h.calls.listing };
    // Nothing was measured while idle.
    expect([before.docker, before.worktree, before.listing]).toEqual([1, 2, 1]);

    viewer.active = true;
    notifyDiskBreakdownViewerActive();
    await settleDiskBreakdownForTests();

    expect(h.calls.docker).toBe(before.docker + 1);
    expect(h.calls.listing).toBe(before.listing + 1);
    expect(h.calls.worktree.slice(before.worktree).sort()).toEqual(WORKTREES.map((worktree) => worktree.path).sort());
    const dirs = h.calls.dir.slice(before.dir);
    expect(dirs.length).toBeGreaterThan(0);
    expect(new Set(dirs).size).toBe(dirs.length);
  });

  it('with isViewerActive false and every source overdue, requestDiskBreakdownResample([one worktree]) measures exactly that worktree: no other du, no Docker read, no listing', async () => {
    const viewer = { active: true };
    const h = harness(WORKTREES);
    h.deps.isViewerActive = () => viewer.active;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    viewer.active = false;
    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    await settleDiskBreakdownForTests();
    const before = { docker: h.calls.docker, worktree: h.calls.worktree.length, dir: h.calls.dir.length, listing: h.calls.listing };

    const target = WORKTREES[0]!.path;
    requestDiskBreakdownResample([`workspace:${target}`]);
    await settleDiskBreakdownForTests();

    expect(h.calls.worktree.slice(before.worktree)).toEqual([target]);
    expect(h.calls.docker).toBe(before.docker);
    expect(h.calls.dir).toHaveLength(before.dir);
    expect(h.calls.listing).toBe(before.listing);
  });
});

describe('nextWorktreeSlot (PAN-6174)', () => {
  const CYCLE = 30 * MINUTE;

  it('returns a time after tickStart, at most one cycle later, and aligned to the slot', () => {
    for (const t of [0, 1_234_567, 900_000]) {
      for (const s of [0, 1, 14, 29]) {
        const due = nextWorktreeSlot(t, s);
        expect(due).toBeGreaterThan(t);
        expect(due).toBeLessThanOrEqual(t + CYCLE);
        expect(((due - s * MINUTE) % CYCLE + CYCLE) % CYCLE).toBe(0);
      }
    }
  });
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

  it('re-reads Docker at 5 minutes, and re-measures each worktree exactly once within 30 minutes, no longer together (PAN-6174)', async () => {
    const h = harness(WORKTREES);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    const dirCallsAfterFirst = h.calls.dir.length;
    expect(h.calls.worktree).toHaveLength(2);

    // With the test's fixed system time, the second worktree's slot comes due
    // at minute 1 and the first worktree's at minute 30 — the two no longer
    // land on the same tick.
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-2'))).toHaveLength(2);
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-1'))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(1);

    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(2);

    await vi.advanceTimersByTimeAsync(24 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.docker).toBe(6);
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-1'))).toHaveLength(1);
    // Caches, Overdeck data and protected roots wait for their 30/60-minute cadence.
    expect(h.calls.dir).toHaveLength(dirCallsAfterFirst);

    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-1'))).toHaveLength(2);
    expect(h.calls.worktree.filter((path) => path.endsWith('feature-pan-2'))).toHaveLength(2);
  });

  it('spreads 30 worktrees over the 30-minute cycle: one per minute, each measured exactly once, Docker still at minute 5', async () => {
    const thirty = Array.from({ length: 30 }, (_, index): WorktreeRecord => ({
      path: `/w/feature-w${index}`, branch: null, issueId: `W-${index}`,
    }));
    const h = harness(thirty);
    h.deps.maxWorktreesPerTick = 30;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree).toHaveLength(30);

    const seenThisCycle = new Map<string, number>();
    for (let tick = 0; tick < 30; tick += 1) {
      const before = h.calls.worktree.length;
      await vi.advanceTimersByTimeAsync(MINUTE);
      await settleDiskBreakdownForTests();
      const thisTick = h.calls.worktree.slice(before);
      expect(thisTick).toHaveLength(1);
      for (const path of thisTick) seenThisCycle.set(path, (seenThisCycle.get(path) ?? 0) + 1);
      if (tick === 4) expect(h.calls.docker).toBe(2); // minute 5 (first tick + this one, 0-indexed)
    }
    expect(seenThisCycle.size).toBe(30);
    expect([...seenThisCycle.values()].every((count) => count === 1)).toBe(true);
  });

  it('a worktree keeps its slot across a listing refresh; an inserted path takes the freed slot and a removed one is never measured again', async () => {
    const paths = Array.from({ length: 30 }, (_, index) => `/w/feature-w1${index}`);
    const worktrees = paths.map((path, index): WorktreeRecord => ({ path, branch: null, issueId: `W1${index}` }));
    const h = harness(worktrees);
    h.deps.maxWorktreesPerTick = 30;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree).toHaveLength(30);

    // First full cycle: everyone measures exactly once more.
    for (let tick = 0; tick < 30; tick += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      await settleDiskBreakdownForTests();
    }
    expect(h.calls.worktree).toHaveLength(60);

    // Mutate the listing in place: the next refreshListing() (due at minute 30
    // from when it last ran, i.e. minute 60 overall) reads this same array.
    const w20Path = '/w/feature-w120';
    const w20Index = worktrees.findIndex((w) => w.path === w20Path);
    worktrees.splice(w20Index, 1);
    const w00: WorktreeRecord = { path: '/w/feature-w100-new', branch: null, issueId: 'W1-NEW' };
    worktrees.unshift(w00);

    const countsBeforeRefresh = new Map(paths.map((path) => [path, h.calls.worktree.filter((p) => p === path).length]));
    const w20CountBeforeRemoval = countsBeforeRefresh.get(w20Path) ?? 0;
    for (let tick = 0; tick < 30; tick += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      await settleDiskBreakdownForTests();
    }

    // Every still-listed original path (all but w20) measured exactly once more.
    for (const path of paths) {
      if (path === w20Path) continue;
      const before = countsBeforeRefresh.get(path) ?? 0;
      const after = h.calls.worktree.filter((p) => p === path).length;
      expect(after - before).toBe(1);
    }
    // w20's own slot comes due once more before the listing refresh (at the
    // last of these 30 ticks) actually drops it from current.worktrees; from
    // that refresh on, it is gone and never measured again.
    const w20CountAfterRefresh = h.calls.worktree.filter((p) => p === w20Path).length;
    expect(w20CountAfterRefresh).toBe(w20CountBeforeRemoval + 1);
    // The new path appeared once, right when the listing refresh picked it up.
    const w00CountAfterFirstRefresh = h.calls.worktree.filter((p) => p === w00.path).length;
    expect(w00CountAfterFirstRefresh).toBe(1);

    // Over the next 30 ticks, w00's reused slot comes due again exactly once
    // (possibly sooner than 30 minutes after it first appeared, since it
    // inherited a slot already partway through its cycle); w20 stays gone.
    for (let tick = 0; tick < 30; tick += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      await settleDiskBreakdownForTests();
    }
    expect(h.calls.worktree.filter((p) => p === w00.path)).toHaveLength(w00CountAfterFirstRefresh + 1);
    expect(h.calls.worktree.filter((p) => p === w20Path)).toHaveLength(w20CountAfterRefresh);
  });

  it('runs at most 1 du call at once when 6 worktrees are due', async () => {
    const six = Array.from({ length: 6 }, (_, index): WorktreeRecord => ({ path: `/w/feature-pan-${index + 1}`, branch: null, issueId: `PAN-${index + 1}` }));
    const h = harness(six);
    h.deps.maxWorktreesPerTick = 6;
    h.du.delayMs = 1000;
    startDiskBreakdownCollector(h.deps);
    await vi.advanceTimersByTimeAsync(30_000);
    await settleDiskBreakdownForTests();

    expect(h.calls.worktree).toHaveLength(6);
    expect(h.du.max).toBe(1);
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
    // Only the two worktrees are on the measured filesystem, so each tick's du
    // work is two 90 s calls, one after the other (1-wide limiter).
    h.deps.measurer.sameDevice = async (path) => path.includes('/workspaces/');
    h.du.delayMs = 90_000;
    startDiskBreakdownCollector(h.deps);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.du.inFlight).toBe(1);

    // The resample and the 60 s interval both arrive while the first tick still waits on du.
    requestDiskBreakdownResample(['docker:volumes-anonymous']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls.docker).toBe(1);
    expect(h.calls.worktree).toHaveLength(1);

    // The first tick ends at 180 s; exactly one queued tick follows and reads Docker again.
    // The second worktree's slot (PAN-6174) is already due by then, so it measures
    // once more; the first worktree's slot is not due yet.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.calls.docker).toBe(2);
    expect(h.calls.worktree).toHaveLength(3);
    expect(h.du.max).toBe(1);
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

describe('worktree du backlog pacing (PAN-6483)', () => {
  const worktreesOf = (n: number) => Array.from({ length: n }, (_, index): WorktreeRecord => ({
    path: `/w/feature-b${index}`, branch: null, issueId: `B-${index}`,
  }));

  it('measures 4 never-measured worktrees per tick on a cold board of 88', async () => {
    expect(DISK_WORKTREE_MAX_PER_TICK).toBe(4);
    // 12:25: the first tick's slots (0-3) next fall due at 12:30-12:33, after the 5 ticks checked here.
    vi.setSystemTime(new Date('2026-12-03T12:25:00.000Z'));
    const h = harness(worktreesOf(88));
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();

    const seen = new Set<string>();
    for (let tick = 0; tick < 5; tick += 1) {
      if (tick > 0) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        await settleDiskBreakdownForTests();
      }
      const thisTick = h.calls.worktree.slice(tick * 4);
      expect(thisTick).toHaveLength(4);
      for (const path of thisTick) {
        expect(seen.has(path)).toBe(false);
        seen.add(path);
      }
    }
    expect(h.calls.worktree).toHaveLength(20);
    expect(seen.size).toBe(20);
  });

  it('measures 4 overdue worktrees when a viewer returns after 40 idle minutes', async () => {
    const viewer = { active: true };
    const h = harness(worktreesOf(10));
    h.deps.isViewerActive = () => viewer.active;
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree).toHaveLength(4);

    viewer.active = false;
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree).toHaveLength(4);

    viewer.active = true;
    notifyDiskBreakdownViewerActive();
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree.slice(4)).toHaveLength(4);
  });

  it('runs a resampled worktree at once, beside a full backlog quota', async () => {
    const worktrees = worktreesOf(10);
    const h = harness(worktrees);
    startDiskBreakdownCollector(h.deps);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree).toEqual(worktrees.slice(0, 4).map((w) => w.path));

    requestDiskBreakdownResample([`workspace:${worktrees[9]!.path}`]);
    await settleDiskBreakdownForTests();
    expect(h.calls.worktree.slice(4).sort()).toEqual([...worktrees.slice(4, 8), worktrees[9]!].map((w) => w.path).sort());
  });
});
