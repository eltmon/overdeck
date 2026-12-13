/**
 * PAN-4223 WI-5: derived lane views. Real conversations DB in a temp
 * OVERDECK_HOME; the enriched list, reports' git facts and the clock are injected.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `lane-views-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

vi.mock('../../overdeck/conversation-list.js', () => ({ getEnrichedConversationList: vi.fn(async () => []) }));
// A pass-through spy: tests count the row reads a build makes (PAN-6481 FR-4).
vi.mock('../lane-rows.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lane-rows.js')>();
  return { ...actual, listAllLaneRows: vi.fn(actual.listAllLaneRows) };
});

const { closeOverdeckDatabase } = await import('../../overdeck/infra.js');
const {
  archiveConversation,
  createConversation,
  markConversationEnded,
  updateSpawnError,
} = await import('../../overdeck/conversations.js');
const { writeWorkerReport } = await import('../../agents/worker/report.js');
const { reportsDir } = await import('../../agents/worker/ids.js');
const { getEnrichedConversationList } = await import('../../overdeck/conversation-list.js');
const { listAllLaneRows } = await import('../lane-rows.js');
const { __resetLaneViewsForTests, invalidateLaneViews, listLaneViews } = await import('../views.js');

type Role = 'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator';
const GIT = { branch: 'hotel/663', head: 'abc1234', ahead: 0, dirty: false };

function root(name: string): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, workspaceId: null });
}

function lane(name: string, parent: string, run: string, key: string, role: Role = 'builder', cwd = join(TEST_HOME, 'lanes', name)): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, workspaceId: null, parentName: parent, lane: { run, key, role } });
}

function deps(enriched: unknown[] = [], now = Date.now()) {
  return {
    enrichedList: vi.fn(async () => enriched),
    gitFacts: vi.fn(async () => GIT),
    now: () => now,
  };
}

/**
 * Deps whose enriched list blocks until the test settles each call, on a
 * mutable clock: a build stays running until `settle(i)` or `fail(i)`.
 */
function gatedDeps(clock: () => number) {
  const calls: Array<{ resolve: (rows: unknown[]) => void; reject: (error: Error) => void }> = [];
  const enrichedList = vi.fn(() => new Promise<readonly unknown[]>((resolve, reject) => { calls.push({ resolve, reject }); }));
  return {
    deps: { enrichedList, gitFacts: vi.fn(async () => GIT), now: clock },
    enrichedList,
    settle: (i: number) => calls[i]!.resolve([]),
    fail: (i: number) => calls[i]!.reject(new Error(`build ${i} failed`)),
  };
}

/** Lets a build that was started reach its enriched-list call (row reads do real I/O), so a count can prove no build started. */
async function flushBuilds(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  __resetLaneViewsForTests();
  invalidateLaneViews();
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('listLaneViews (PAN-4223 WI-5)', () => {
  it('derives activity by the D10 table, first match wins', async () => {
    root('d10-root');
    for (const name of ['d10-failed', 'd10-needs', 'd10-working', 'd10-idle', 'd10-starting', 'd10-stopped']) lane(name, 'd10-root', 'd10', name.slice(4));
    updateSpawnError('d10-failed', 'spawn failed');
    markConversationEnded('d10-stopped');
    const enriched = [
      { name: 'd10-failed', sessionAlive: true, isWorking: true },
      { name: 'd10-needs', sessionAlive: true, isWorking: true, pendingInputCount: 1 },
      { name: 'd10-working', sessionAlive: true, isWorking: true },
      { name: 'd10-idle', sessionAlive: true, isWorking: false, pendingInputCount: 0 },
    ];

    const views = await listLaneViews({ run: 'd10' }, deps(enriched));
    expect(Object.fromEntries(views.map((view) => [view.name, view.activity]))).toEqual({
      'd10-failed': 'failed-to-start',
      'd10-needs': 'needs-you',
      'd10-working': 'working',
      'd10-idle': 'idle',
      'd10-starting': 'starting',
      'd10-stopped': 'stopped',
    });
  });

  it('ages an unstarted row out of starting after 3 minutes', async () => {
    root('age-root');
    lane('age-lane', 'age-root', 'age', 'k');
    const [view] = await listLaneViews({ run: 'age' }, deps([], Date.now() + 3 * 60_000 + 1));
    expect(view?.activity).toBe('stopped');
  });

  it('lists an archived lane as stopped with no git facts, and counts it toward later iterations', async () => {
    root('arch-root');
    lane('arch-i1', 'arch-root', 'arch', 'k', 'builder', join(TEST_HOME, 'lanes', 'arch-k'));
    archiveConversation('arch-i1');
    lane('arch-i2', 'arch-root', 'arch', 'k', 'builder', join(TEST_HOME, 'lanes', 'arch-k-i2'));
    lane('arch-i2-reuse', 'arch-root', 'arch', 'k', 'builder', join(TEST_HOME, 'lanes', 'arch-k-i2'));

    const views = await listLaneViews({ run: 'arch' }, deps([{ name: 'arch-i1', sessionAlive: true }]));
    const byName = Object.fromEntries(views.map((view) => [view.name, view]));
    expect(byName['arch-i1']).toMatchObject({ archived: true, activity: 'stopped', git: null, iteration: 1 });
    expect(byName['arch-i2']).toMatchObject({ archived: false, iteration: 2, git: GIT });
    expect(byName['arch-i2-reuse']?.iteration).toBe(2);
  });

  it('counts iterations over the whole (run, key, role) group even when the filter narrows the rows', async () => {
    root('iter-root-a');
    root('iter-root-b');
    lane('iter-a', 'iter-root-a', 'iter', 'k', 'builder', join(TEST_HOME, 'lanes', 'iter-k'));
    lane('iter-b', 'iter-root-b', 'iter', 'k', 'builder', join(TEST_HOME, 'lanes', 'iter-k-i2'));
    const [view] = await listLaneViews({ parentName: 'iter-root-b' }, deps());
    expect(view).toMatchObject({ name: 'iter-b', iteration: 2, parentName: 'iter-root-b' });
  });

  it('omits successors, gives play lanes no git facts, and reports the highest-seq report', async () => {
    root('mix-root');
    createConversation({ name: 'mix-successor', tmuxSession: 'conv-mix-successor', cwd: TEST_HOME, workspaceId: null, parentName: 'mix-root' });
    lane('mix-play', 'mix-root', 'mix', 'cold', 'play');
    lane('mix-builder', 'mix-root', 'mix', 'b');
    await writeWorkerReport('conv-mix-builder', { body: 'first', status: 'blocked' });
    await writeWorkerReport('conv-mix-builder', { body: 'second', git: { head: 'def5678', branch: 'mix/b' } });
    const injected = deps();

    const views = await listLaneViews({ parentName: 'mix-root' }, injected);
    expect(views.map((view) => view.name)).toEqual(['mix-play', 'mix-builder']);
    expect(views[0]).toMatchObject({ role: 'play', git: null, report: null });
    expect(views[1]?.report).toMatchObject({ seq: 2, status: 'done', head: 'def5678', branch: 'mix/b' });
    expect(injected.gitFacts).toHaveBeenCalledTimes(1);
  });

  describe('memo (PAN-6481 FR-1)', () => {
    it('stamps completion: a 25 s build is fresh until settledAt + 19_999; cold concurrent callers share one build (ac1)', async () => {
      root('memo-root');
      lane('memo-lane', 'memo-root', 'memo', 'k');
      let t = Date.now();
      const gate = gatedDeps(() => t);

      const callers = [0, 1, 2].map(() => listLaneViews({ run: 'memo' }, gate.deps));
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(1));
      t += 25_000;
      gate.settle(0);
      const [first, second, third] = await Promise.all(callers);
      expect(second).toBe(first);
      expect(third).toBe(first);

      t += 19_999;
      expect(await listLaneViews({ run: 'memo' }, gate.deps)).toBe(first);
      await flushBuilds();
      expect(gate.enrichedList).toHaveBeenCalledTimes(1);
    });

    it('answers a 20 s old result at once with one background build, and waits for a build at 120 s (ac2)', async () => {
      root('swr-root');
      lane('swr-lane', 'swr-root', 'swr', 'k');
      let t = Date.now();
      const gate = gatedDeps(() => t);
      const cold = listLaneViews({ run: 'swr' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(1));
      gate.settle(0);
      const first = await cold;

      t += 20_000;
      expect(await listLaneViews({ run: 'swr' }, gate.deps)).toBe(first);
      expect(await listLaneViews({ run: 'swr' }, gate.deps)).toBe(first);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(2));
      await flushBuilds();
      expect(gate.enrichedList).toHaveBeenCalledTimes(2);
      gate.settle(1);
      await vi.waitFor(async () => expect(await listLaneViews({ run: 'swr' }, gate.deps)).not.toBe(first));
      expect(gate.enrichedList).toHaveBeenCalledTimes(2);
      const second = await listLaneViews({ run: 'swr' }, gate.deps);

      t += 120_000;
      const waiting = listLaneViews({ run: 'swr' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(3));
      gate.settle(2);
      const third = await waiting;
      expect(third).not.toBe(second);
      expect(third).not.toBe(first);
    });

    it('queues one rebuild for five invalidations during a running build (ac3)', async () => {
      root('inval-root');
      lane('inval-lane', 'inval-root', 'inval', 'k');
      const t = Date.now();
      const gate = gatedDeps(() => t);
      const before = listLaneViews({ run: 'inval' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(1));

      const after: Array<Promise<unknown>> = [];
      for (let i = 0; i < 5; i++) {
        invalidateLaneViews();
        after.push(listLaneViews({ run: 'inval' }, gate.deps));
      }
      expect(gate.enrichedList).toHaveBeenCalledTimes(1);
      gate.settle(0);
      const first = await before;
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(2));
      gate.settle(1);
      const results = await Promise.all(after);

      expect(gate.enrichedList).toHaveBeenCalledTimes(2);
      expect(results[0]).not.toBe(first);
      for (const result of results) expect(result).toBe(results[0]);
    });

    it('keeps the previous result when a background build fails, and rejects a cold caller; the next call builds again (ac4)', async () => {
      root('fail-root');
      lane('fail-lane', 'fail-root', 'fail', 'k');
      let t = Date.now();
      const gate = gatedDeps(() => t);
      const cold = listLaneViews({ run: 'fail' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(1));
      gate.settle(0);
      const first = await cold;

      t += 20_000;
      expect(await listLaneViews({ run: 'fail' }, gate.deps)).toBe(first);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(2));
      gate.fail(1);
      await vi.waitFor(async () => {
        expect(await listLaneViews({ run: 'fail' }, gate.deps)).toBe(first);
        expect(gate.enrichedList).toHaveBeenCalledTimes(3);
      });
      gate.settle(2);

      const coldFail = listLaneViews({ run: 'fail', key: 'k' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(4));
      gate.fail(3);
      await expect(coldFail).rejects.toThrow('build 3 failed');
      const retry = listLaneViews({ run: 'fail', key: 'k' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(5));
      gate.settle(4);
      expect(await retry).toHaveLength(1);
    });

    it('keeps 128 keys in least-recently-used order and never evicts a key with a running build (ac5)', async () => {
      root('lru-root');
      lane('lru-lane', 'lru-root', 'lru', 'k');
      lane('lru-blocked', 'lru-root', 'lru-blocked', 'k');
      const t = Date.now();
      const kept = deps([], t);
      const first = await listLaneViews({ run: 'lru' }, kept);
      const gate = gatedDeps(() => t);
      const blocked = listLaneViews({ run: 'lru-blocked' }, gate.deps);
      await vi.waitFor(() => expect(gate.enrichedList).toHaveBeenCalledTimes(1));

      const others: Array<{ run: string }> = Array.from({ length: 128 }, (_, i) => ({ run: `lru-other-${i}` }));
      const empty = await listLaneViews(others[0], deps([], t));
      for (const filter of others.slice(1, 126)) await listLaneViews(filter, deps([], t));
      expect(await listLaneViews({ run: 'lru' }, kept)).toBe(first);
      for (const filter of others.slice(126)) await listLaneViews(filter, deps([], t));

      expect(await listLaneViews({ run: 'lru' }, kept)).toBe(first);
      await flushBuilds();
      expect(kept.enrichedList).toHaveBeenCalledTimes(1);
      expect(await listLaneViews(others[0], deps([], t))).not.toBe(empty);

      const joined = listLaneViews({ run: 'lru-blocked' }, gate.deps);
      await flushBuilds();
      gate.settle(0);
      expect(await joined).toBe(await blocked);
      expect(gate.enrichedList).toHaveBeenCalledTimes(1);
    });
  });

  it('flags a superseded, ended, reported builder i1 as reapable, pointing at i2; i2 is never reapable (view-reapable.ac1)', async () => {
    root('reap-root');
    lane('reap-i1', 'reap-root', 'reap', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap-k'));
    lane('reap-i2', 'reap-root', 'reap', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap-k-i2'));
    await writeWorkerReport('conv-reap-i1', { body: 'done', git: { head: 'abc1234', branch: 'reap/k' } });
    markConversationEnded('reap-i1');

    const views = await listLaneViews({ run: 'reap' }, deps());
    const byName = Object.fromEntries(views.map((view) => [view.name, view]));
    expect(byName['reap-i1']).toMatchObject({ reapable: true, supersededBy: 'reap-i2' });
    expect(byName['reap-i2']).toMatchObject({ reapable: false, supersededBy: null });
  });

  it('still flags i1 reapable under a parent-narrowed filter, since the rule runs over every row of the (run, key) (view-reapable.ac2)', async () => {
    root('reap2-root-a');
    root('reap2-root-b');
    lane('reap2-i1', 'reap2-root-a', 'reap2', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap2-k'));
    lane('reap2-i2', 'reap2-root-b', 'reap2', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap2-k-i2'));
    await writeWorkerReport('conv-reap2-i1', { body: 'done', git: { head: 'def5678', branch: 'reap2/k' } });
    markConversationEnded('reap2-i1');

    const views = await listLaneViews({ parentName: 'reap2-root-a' }, deps());
    expect(views.map((view) => view.name)).toEqual(['reap2-i1']);
    expect(views[0]).toMatchObject({ reapable: true, supersededBy: 'reap2-i2' });
  });

  it('never flags an archived lane as reapable (view-reapable.ac3)', async () => {
    root('reap3-root');
    lane('reap3-i1', 'reap3-root', 'reap3', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap3-k'));
    lane('reap3-i2', 'reap3-root', 'reap3', 'k', 'builder', join(TEST_HOME, 'lanes', 'reap3-k-i2'));
    await writeWorkerReport('conv-reap3-i1', { body: 'done', git: { head: 'fed9876', branch: 'reap3/k' } });
    archiveConversation('reap3-i1');

    const views = await listLaneViews({ run: 'reap3' }, deps([{ name: 'reap3-i1', sessionAlive: true }]));
    const byName = Object.fromEntries(views.map((view) => [view.name, view]));
    expect(byName['reap3-i1']).toMatchObject({ archived: true, reapable: false, supersededBy: null });
  });

  describe('build reads (PAN-6481 FR-4)', () => {
    it('reads liveness from the enriched list with allowStale (ac1)', async () => {
      root('stale-root');
      lane('stale-lane', 'stale-root', 'stale', 'k');
      vi.mocked(getEnrichedConversationList).mockClear();

      await listLaneViews({ run: 'stale' }, { gitFacts: vi.fn(async () => GIT), now: () => Date.now() });
      expect(getEnrichedConversationList).toHaveBeenCalledWith(500, 0, { allowStale: true });
    });

    it('shows a new report on an archived lane after it is written (ac2)', async () => {
      root('rep-root');
      lane('rep-lane', 'rep-root', 'rep', 'k');
      await writeWorkerReport('conv-rep-lane', { body: 'first' });
      archiveConversation('rep-lane');
      const [before] = await listLaneViews({ run: 'rep' }, { enrichedList: async () => [], now: () => Date.now() });
      expect(before?.report?.seq).toBe(1);

      await writeWorkerReport('conv-rep-lane', { body: 'second', status: 'blocked' });
      invalidateLaneViews();
      const [after] = await listLaneViews({ run: 'rep' }, { enrichedList: async () => [], now: () => Date.now() });
      expect(after?.report).toMatchObject({ seq: 2, status: 'blocked' });
    });

    it('answers a lane whose reports directory is unchanged from the cache, without reading its files (ac3)', async () => {
      root('hit-root');
      lane('hit-lane', 'hit-root', 'hit', 'k');
      await writeWorkerReport('conv-hit-lane', { body: 'done' });
      const views = { enrichedList: async () => [], gitFacts: vi.fn(async () => GIT), now: () => Date.now() };
      const [before] = await listLaneViews({ run: 'hit' }, views);
      expect(before?.report?.status).toBe('done');

      const dir = reportsDir('conv-hit-lane');
      const dirMtime = statSync(dir).mtimeMs;
      const file = join(dir, '0001.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'blocked' }));
      expect(statSync(dir).mtimeMs).toBe(dirMtime);
      invalidateLaneViews();

      const [after] = await listLaneViews({ run: 'hit' }, views);
      expect(after?.report?.status).toBe('done');
    });

    it('reads the (run, key) groups again only for a parent or role filter (ac4)', async () => {
      root('grp-root');
      lane('grp-builder', 'grp-root', 'grp', 'k');
      lane('grp-critic', 'grp-root', 'grp', 'k', 'critic');
      const rowReads = vi.mocked(listAllLaneRows);

      rowReads.mockClear();
      expect(await listLaneViews({ run: 'grp' }, deps())).toHaveLength(2);
      expect(rowReads).toHaveBeenCalledTimes(1);

      rowReads.mockClear();
      expect(await listLaneViews({ parentName: 'grp-root' }, deps())).toHaveLength(2);
      expect(rowReads).toHaveBeenCalledTimes(2);
      expect(rowReads).toHaveBeenLastCalledWith({ run: 'grp', key: 'k' });

      rowReads.mockClear();
      expect(await listLaneViews({ run: 'grp', role: 'critic' }, deps())).toHaveLength(1);
      expect(rowReads).toHaveBeenCalledTimes(2);
    });
  });
});
