/**
 * PAN-7678: one rotation gives every registered project its periodic refresh, the longest waiting first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createProjectResourceRefreshQueue,
  PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS as INTERVAL_MS,
  PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS as DEBOUNCE_MS,
  startProjectResourceConvergence,
  type ProjectResourceRefreshContext,
} from '../../../src/dashboard/server/services/project-resource-refresh-queue.js';
import { setKeptListStore } from '../../../src/dashboard/server/services/resource-kept-list.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';
import { NOTHING_RESTS, setResting } from '../../../src/lib/projects/resting.js';

const registered = vi.hoisted(() => ({ list: [] as Array<{ key: string; config: unknown }> }));
vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  listProjectsSync: () => registered.list,
}));

const project = (name: string): ProjectConfig => ({ name, path: `/${name}`, issue_prefix: name.toUpperCase() });
const projects = (count: number) => Array.from({ length: count }, (_, i) => project(`p${i}`));
const paths = (list: ProjectConfig[]) => list.map((entry) => entry.path);

/** The shortest step: one periodic turn per debounce plus 1 s. */
const STEP_MS = DEBOUNCE_MS + 1_000;

const neverScanned = () => null;

function recordingQueue(gatherMs = 0) {
  const batches: Array<{ at: number; paths: string[]; reasons: string[][] }> = [];
  const queue = createProjectResourceRefreshQueue({
    refreshProjects: async (batch: ProjectConfig[], context: ProjectResourceRefreshContext) => {
      batches.push({
        at: Date.now(),
        paths: paths(batch),
        reasons: batch.map((entry) => [...(context.reasonsByProjectPath.get(entry.path) ?? [])]),
      });
      if (gatherMs > 0) await new Promise((resolve) => setTimeout(resolve, gatherMs)); // wall-clock-ok: fake timers
    },
  });
  /** The periodic turns, in the order the projects were gathered. */
  const turns = () => batches.flatMap((batch) =>
    batch.paths.filter((_, i) => batch.reasons[i]!.includes('periodic-convergence')));
  return { queue, batches, turns };
}

/** Advance in steps until `done`, so that a test stops right after a given turn. */
async function advanceUntil(done: () => boolean): Promise<void> {
  // turn-count-ok: only fake timers and mocks move the condition, so no machine is too slow for the budget.
  for (let i = 0; i < 100_000 && !done(); i++) await vi.advanceTimersByTimeAsync(100);
  expect(done()).toBe(true);
}

describe('periodic project resource refresh (PAN-7678)', () => {
  let stops: Array<() => void> = [];

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const stop of stops) stop();
    stops = [];
    setKeptListStore(null);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function start(
    queue: ReturnType<typeof recordingQueue>['queue'],
    listProjects: () => ProjectConfig[],
    lastScanAt: ((path: string) => string | null) | undefined = neverScanned,
  ) {
    const stop = startProjectResourceConvergence(queue, listProjects, lastScanAt);
    stops.push(stop, () => queue.stop());
    return () => { stop(); queue.stop(); };
  }

  it('500 projects each get a turn before one gets a second', async () => {
    const { queue, batches, turns } = recordingQueue();
    start(queue, () => projects(500));

    await advanceUntil(() => turns().length >= 1_000);

    expect(new Set(turns().slice(0, 500))).toEqual(new Set(paths(projects(500))));
    expect(new Set(turns().slice(500, 1_000))).toEqual(new Set(paths(projects(500))));
    const gaps = batches.slice(1).map((batch, i) => batch.at - batches[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(STEP_MS);
  });

  it('10 projects each get one turn in 5 minutes, spread, and none before the first 5 minutes', async () => {
    const { queue, batches, turns } = recordingQueue();
    start(queue, () => projects(10));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(batches).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect([...turns()].sort()).toEqual(paths(projects(10)).sort());
    const gaps = batches.slice(1).map((batch, i) => batch.at - batches[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(INTERVAL_MS / 10);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(turns()).toHaveLength(20);
  });

  /** A plan where every `round` project is due, and of the others those in `due` until their turn. */
  function planOf(round: ReadonlySet<string>, due: Set<string>) {
    const heard: string[] = [];
    const noteNothingDue = vi.fn();
    const plan = {
      groupOf: ({ path }: ProjectConfig) => (round.has(path) ? 'round' as const : 'pace' as const),
      isDue: ({ path }: ProjectConfig) => round.has(path) || due.has(path),
      noteTurn: ({ path }: ProjectConfig) => { heard.push(path); due.delete(path); },
      noteNothingDue,
    };
    return { plan, heard, noteNothingDue };
  }

  it('tells the plan of each turn, and of no event refresh (PAN-7681)', async () => {
    const { queue, turns } = recordingQueue();
    const list = projects(10);
    const { plan, heard } = planOf(new Set(paths(list)), new Set());
    stops.push(startProjectResourceConvergence(queue, () => list, neverScanned, plan), () => queue.stop());
    queue.enqueueProject(list[3]!, 'agent.started');

    await advanceUntil(() => turns().length >= 20);

    expect(heard.slice(0, 20)).toEqual(turns());
  });

  it('both groups take turns while both have a due project, the longest waiting of each first (PAN-7681)', async () => {
    const { queue, batches, turns } = recordingQueue();
    const { plan } = planOf(new Set(['/p4', '/p5']), new Set(['/p0', '/p1', '/p2']));
    const lastScanAt = (path: string) => `2026-12-0${path === '/p0' ? 3 : 1}T00:00:00.000Z`;
    stops.push(startProjectResourceConvergence(queue, () => projects(6), lastScanAt, plan), () => queue.stop());

    await advanceUntil(() => turns().length >= 8);

    expect(turns().slice(0, 8)).toEqual(['/p4', '/p1', '/p5', '/p2', '/p4', '/p0', '/p5', '/p4']);
    expect(batches.slice(0, 2).map(({ reasons }) => reasons[0])).toEqual([['periodic-convergence'], ['periodic-convergence', 'details-due']]);
  });

  it('a step with nothing due gathers nothing and says so; the next one looks again (PAN-7681)', async () => {
    const { queue, batches, turns } = recordingQueue();
    const due = new Set<string>();
    const { plan, noteNothingDue } = planOf(new Set(), due);
    stops.push(startProjectResourceConvergence(queue, () => projects(5), neverScanned, plan), () => queue.stop());

    await vi.advanceTimersByTimeAsync(2 * INTERVAL_MS - 1);
    expect(batches).toEqual([]);
    expect(noteNothingDue).toHaveBeenCalledTimes(5);

    due.add('/p2');
    await vi.advanceTimersByTimeAsync(INTERVAL_MS / 5);
    expect(turns()).toEqual(['/p2']);
  });

  it('a project added in the middle of a round gets the next turn, then waits for a whole round', async () => {
    const list = projects(500);
    const { queue, turns } = recordingQueue();
    // Every registered project was scanned once; the new one never was.
    start(queue, () => list, (path) => (path === '/added' ? null : '2026-12-27T00:00:00.000Z'));

    await advanceUntil(() => turns().length >= 100);
    const before = turns().length;
    list.push(project('added'));

    await advanceUntil(() => turns().length >= before + 502);
    const after = turns().slice(before);
    expect(after[0]).toBe('/added');
    expect(after.indexOf('/added', 1)).toBe(501);
  });

  it('a project added after the first round gets the next turn', async () => {
    const list = projects(200);
    const { queue, turns } = recordingQueue();
    start(queue, () => list);

    await advanceUntil(() => turns().length >= 250);
    const before = turns().length;
    list.push(project('added'));

    await advanceUntil(() => turns().length >= before + 1);
    expect(turns()[before]).toBe('/added');
  });

  it('an event goes first and does not count as a turn', async () => {
    const { queue, batches, turns } = recordingQueue(5_000);
    const list = projects(500);
    start(queue, () => list);

    // p0 is being gathered and p1 waits for its turn.
    await advanceUntil(() => batches.length === 1 && queue.getState().pendingProjectPaths.includes('/p1'));
    queue.enqueueProject(list[300]!, 'agent.started');

    await advanceUntil(() => batches.length >= 2);
    expect(batches[1]!.paths).toEqual(['/p300', '/p1']);
    expect(batches[1]!.reasons[0]).toEqual(['agent.started']);

    await advanceUntil(() => turns().length >= 500);
    expect(new Set(turns().slice(0, 500))).toEqual(new Set(paths(list)));
  });

  it('slow gathers do not pile up', async () => {
    const { queue, batches, turns } = recordingQueue(5_000);
    start(queue, () => projects(200));

    await advanceUntil(() => turns().length >= 200);

    expect(Math.max(...batches.map((batch) => batch.paths.length))).toBe(1);
    expect(new Set(turns())).toEqual(new Set(paths(projects(200))));
    // The next one waits while one runs: no gap between two gathers beyond the debounce.
    const gaps = batches.slice(1).map((batch, i) => batch.at - batches[i]!.at);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(5_000 + DEBOUNCE_MS);
  });

  it('after a restart it goes on with those that waited longest', async () => {
    const list = projects(500);
    const scannedAt = new Map(list.map((entry) => [entry.path, '2026-12-01T00:00:00.000Z']));
    const lastScanAt = (path: string) => scannedAt.get(path) ?? null;
    const first = recordingQueue();
    const stopFirst = start(first.queue, () => list, lastScanAt);

    await advanceUntil(() => first.turns().length >= 100);
    stopFirst();
    const done = first.turns();
    expect(done).toHaveLength(100);
    for (const path of done) scannedAt.set(path, new Date().toISOString());

    const second = recordingQueue();
    start(second.queue, () => list, lastScanAt);
    await advanceUntil(() => second.turns().length >= 400);

    expect(new Set(second.turns().slice(0, 400))).toEqual(
      new Set(paths(list).filter((path) => !done.includes(path))),
    );
  });

  it('takes the time of the last scan from the kept issue list by default', async () => {
    const at: Record<string, string> = {
      '/p0': '2026-12-03T00:00:00.000Z',
      '/p1': '2026-12-02T00:00:00.000Z',
      '/p3': '2026-12-01T00:00:00.000Z',
    };
    setKeptListStore({
      getStale: (_tracker, path) => (at[path] ? { data: [], lastUpdatedAt: at[path] } : null),
      set: () => undefined,
    });
    const { queue, turns } = recordingQueue();
    stops.push(startProjectResourceConvergence(queue, () => projects(4)), () => queue.stop());

    await vi.advanceTimersByTimeAsync(2 * INTERVAL_MS - 1);

    expect(turns()).toEqual(['/p2', '/p3', '/p1', '/p0']);
  });

  it('a list that cannot be read is tried again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queue, turns } = recordingQueue();
    let broken = true;
    const listProjects = vi.fn(() => {
      if (broken) {
        broken = false;
        throw new Error('Failed to parse projects.yaml');
      }
      return projects(3);
    });
    start(queue, listProjects);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain('[project-resource-refresh]');

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(listProjects).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(STEP_MS);
    expect(turns()).toEqual(['/p0']);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('projects that rest (PAN-7684)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    setResting(NOTHING_RESTS, 0);
    vi.useRealTimers();
  });

  it('have no turn, and 200 that wake up at once get theirs one after another at the usual step', async () => {
    const all = projects(201);
    registered.list = all.map((config) => ({ key: config.name, config }));
    setResting({ projects: all.slice(1).map((config) => config.name), repositories: [], linear: false }, 24 * 60 * 60_000);
    const { queue, batches, turns } = recordingQueue();
    const stop = startProjectResourceConvergence(queue, undefined, neverScanned);
    await vi.advanceTimersByTimeAsync(4 * INTERVAL_MS);
    expect(new Set(turns())).toEqual(new Set(['/p0']));

    const before = batches.length;
    setResting(NOTHING_RESTS, 0);
    await advanceUntil(() => new Set(turns()).size === 201);
    stop();
    queue.stop();
    const woken = batches.slice(before);
    expect(woken.every((batch) => batch.paths.length === 1)).toBe(true);
    const gaps = woken.slice(1).map((batch, index) => batch.at - woken[index]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(STEP_MS);
  });
});
