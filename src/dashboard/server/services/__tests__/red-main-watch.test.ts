import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MainCiState } from '../../../../lib/ci/red-main.js';
import { keepMissingWorkflows } from '../../../../lib/ci/project-ci-github.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { UNFINISHED_REREAD_MS, heldRedCi, keepWatchedCi, noteRecoveredWritten, recoveredWritten, resetRedMainWatchForTests, watchCi, watchPrText, watchedCiHead, watchRepairs } from '../red-main-watch.js';

const project = { key: 'overdeck', repo: 'o/r' };
const green: MainCiState = { verdict: { kind: 'green', sha: 'a' }, recovered: [], settled: [], unfinished: false, ciHead: 'a' };
const red = { verdict: { kind: 'red', sha: 'b', runId: 7, url: 'run-7', quiet: false }, recovered: [], settled: [], unfinished: false, ciHead: 'a' } as unknown as MainCiState;

const quietRed = { ...red, verdict: { ...red.verdict, quiet: true } } as MainCiState;
type Record_ = Parameters<typeof watchCi>[1];
const record = (suites: Record<string, { conclusion: string | null; status?: string; htmlUrl?: string }>, headSha = 'a'): Record_ =>
  ({ headSha, suites: Object.fromEntries(Object.entries(suites).map(([id, suite]) => [id, { status: 'completed', ...suite }])) }) as unknown as Record_;

const world = { branch: { sha: 'a', checks: 'success' } as { sha: string; checks: string } | null, open: [] as Array<{ key: { number: number }; updatedAt: string; title: string }>, refresh: vi.fn(async () => undefined) };
const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
let unregister: () => void;

beforeEach(() => {
  // A kept red ends with the UTC day, so no test may cross midnight by chance.
  vi.useFakeTimers({ now: Date.parse('2026-12-26T10:00:00Z') });
  resetRedMainWatchForTests();
  Object.assign(world, { branch: { sha: 'a', checks: 'success' }, open: [] });
  world.refresh.mockClear();
  unregister = setGitHubLocalState({
    defaultBranch: () => (world.branch ? answer(world.branch) : null),
    openPullRequests: () => answer(world.open), finishedPullRequests: () => answer([]),
    pullRequest: (_repo: string, number: number) => { const pr = world.open.find((row) => row.key.number === number); return pr ? answer(pr) : null; },
    pullRequestByHead: () => null, issuesChangedAt: () => null, refresh: world.refresh, hold: () => () => undefined, onChange: () => () => undefined,
  } as unknown as GitHubLocalState);
});
afterEach(() => { unregister(); setResting(NOTHING_RESTS, 0); vi.useRealTimers(); });

async function hour(read: () => Promise<{ state: MainCiState; error?: unknown }>): Promise<void> {
  for (let minute = 0; minute < 60; minute += 1) {
    await watchCi(project, null, read);
    await vi.advanceTimersByTimeAsync(60_000);
  }
}

describe('watchCi after a restart (PAN-7419)', () => {
  const entries = new Map<string, { mark: string; value: unknown; at: number }>();
  beforeEach(() => {
    entries.clear();
    const store = { get: (key: string, mark: string) => (entries.get(key)?.mark === mark ? entries.get(key)! : null), set: (key: string, mark: string, value: unknown) => void entries.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: Date.now() }), delete: (key: string) => void entries.delete(key) };
    keepWatchedCi(store);
    keepMissingWorkflows(store);
  });
  afterEach(() => { keepWatchedCi(null); keepMissingWorkflows(null); });
  const notFound = { state: { verdict: { kind: 'unknown' as const }, recovered: [], settled: [] }, error: new Error('gh: Not Found (HTTP 404)') };
  /** How often a dashboard that starts after `first` was read asks GitHub in its first hour. */
  async function readsAfterRestart(first: { state: MainCiState; error?: unknown }, meanwhile: () => void = () => {}): Promise<number> {
    await watchCi(project, null, async () => first);
    resetRedMainWatchForTests();
    meanwhile();
    const read = vi.fn(async () => first);
    await hour(read);
    return read.mock.calls.length;
  }

  it('does not read a settled branch that did not move, nor ask again for a workflow that is missing', async () => {
    expect(await readsAfterRestart({ state: green })).toBe(0);
    entries.clear();
    resetRedMainWatchForTests();
    expect(await readsAfterRestart(notFound)).toBe(0);
    expect(await readsAfterRestart(notFound, () => { world.branch = { sha: 'b', checks: 'none' }; })).toBe(1);
  });

  it('reads it when the branch moved meanwhile', async () => {
    expect(await readsAfterRestart({ state: green }, () => { world.branch = { sha: 'b', checks: 'success' }; })).toBe(1);
  });

  it.each([
    ['red that holds merges', { state: red }], ['of an older commit', { state: { ...green, ciHead: 'older' } }], ['unfinished', { state: { ...green, unfinished: true } }],
    ['refused', { state: { ...green, verdict: { kind: 'unknown' as const } }, error: new NetworkPausedError('api.github.com', 'offline', 0) }],
  ])('reads one that was %s', async (_, first) => {
    expect(await readsAfterRestart(first)).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ['a quiet red', 'failure', quietRed], ['a green with a recovered run', 'success', { ...green, recovered: [{ id: 1 }] } as unknown as MainCiState],
    ['a branch without a push run', 'none', { ...green, verdict: { kind: 'unknown' }, ciHead: null } as MainCiState],
  ])('does not read %s again, and answers the same (PAN-7437)', async (_, checks, state) => {
    world.branch = { sha: 'a', checks };
    expect(await readsAfterRestart({ state })).toBe(0);
    expect(await watchCi(project, null, async () => { throw new Error('not asked'); })).toEqual(state);
  });

  it.each([
    ['green while GitHub says failure', 'failure', green], ['quiet red while GitHub says success', 'success', quietRed],
    ['green while GitHub says pending', 'pending', green], ['unknown while GitHub says failure', 'failure', { ...green, verdict: { kind: 'unknown' }, ciHead: null } as MainCiState],
  ])('does not keep %s (PAN-7437)', async (_, checks, state) => {
    world.branch = { sha: 'a', checks };
    expect(await readsAfterRestart({ state })).toBe(1);
  });

  it('reads a quiet red again on the next day, and when somebody opens a pull request (PAN-7437)', async () => {
    world.branch = { sha: 'a', checks: 'failure' };
    expect(await readsAfterRestart({ state: quietRed }, () => { world.open = [{ key: { number: 9 }, updatedAt: 't', title: 'x' }]; })).toBe(1);
    resetRedMainWatchForTests();
    entries.clear();
    expect(await readsAfterRestart({ state: quietRed }, () => vi.setSystemTime(Date.parse('2026-12-27T00:01:00Z')))).toBe(1);
  });

  it('reads a rerun of the same commit when it starts and when it ends (PAN-7437)', async () => {
    await watchCi(project, null, async () => ({ state: green }));
    resetRedMainWatchForTests();
    const states: MainCiState[] = [{ ...green, verdict: { kind: 'unknown' }, unfinished: true }, red];
    const read = vi.fn(async () => ({ state: states.shift()! }));
    expect((await watchCi(project, null, read)).verdict.kind).toBe('green');
    world.branch = { sha: 'a', checks: 'pending' };
    expect((await watchCi(project, null, read)).verdict.kind).toBe('unknown');
    world.branch = { sha: 'a', checks: 'failure' };
    expect((await watchCi(project, null, read)).verdict.kind).toBe('red');
    expect(read).toHaveBeenCalledTimes(2);
  });

  describe('the first CI record after a start (PAN-7437)', () => {
    /** Whether a dashboard that starts with a kept answer reads when this record appears. */
    async function reads(checks: string, state: MainCiState, first: Record_): Promise<number> {
      world.branch = { sha: 'a', checks };
      await watchCi(project, null, async () => ({ state }));
      resetRedMainWatchForTests();
      const read = vi.fn(async () => ({ state }));
      await watchCi(project, null, read);
      await watchCi(project, first, read);
      return read.mock.calls.length;
    }

    it('is no change when it says the same, also after one more restart', async () => {
      expect(await reads('success', green, record({ 1: { conclusion: 'success' }, 2: { conclusion: 'skipped' } }))).toBe(0);
      resetRedMainWatchForTests();
      const read = vi.fn(async () => ({ state: green }));
      await watchCi(project, record({ 1: { conclusion: 'success' }, 2: { conclusion: 'skipped' } }), read);
      expect(read).not.toHaveBeenCalled();
      await watchCi(project, record({ 1: { conclusion: 'success' }, 2: { conclusion: 'success' } }), read);
      expect(read).toHaveBeenCalledTimes(1);
      entries.clear();
      resetRedMainWatchForTests();
      expect(await reads('failure', quietRed, record({ 7: { conclusion: 'failure', htmlUrl: 'run-7' }, 8: { conclusion: 'success', htmlUrl: 'run-8' } }))).toBe(0);
    });

    it.each([
      ['another commit', 'success', green, record({ 1: { conclusion: 'success' } }, 'b')],
      ['a failed suite under a green', 'success', green, record({ 1: { conclusion: 'failure' } })],
      ['a running suite', 'success', green, record({ 1: { conclusion: null, status: 'in_progress' } })],
      ['that the red run passed', 'failure', quietRed, record({ 7: { conclusion: 'success', htmlUrl: 'run-7' }, 8: { conclusion: 'failure', htmlUrl: 'run-8' } })],
    ])('is read when it says %s', async (_, checks, state, first) => {
      expect(await reads(checks, state, first)).toBe(1);
    });
  });

  it('never asks GitHub whether a workflow exists that the refill found missing (PAN-7437)', async () => {
    entries.set('no-workflow:o/r', { mark: 'a', value: true, at: Date.now() });
    const read = vi.fn(async () => ({ state: green }));
    await hour(read);
    expect(read).not.toHaveBeenCalled();
    world.branch = { sha: 'b', checks: 'none' };
    await watchCi(project, null, read);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('remembers which recovered runs were written down (PAN-7437)', () => {
    noteRecoveredWritten('recovered:o/r:1');
    expect([recoveredWritten('recovered:o/r:1'), recoveredWritten('recovered:o/r:2')]).toEqual([true, false]);
  });

  it('names the CI head for the refill only when it was read for this commit in the last five minutes (PAN-7437)', async () => {
    await watchCi(project, null, async () => ({ state: green }));
    expect([watchedCiHead(project.key, 'a'), watchedCiHead(project.key, 'b'), watchedCiHead('other', 'a')]).toEqual(['a', null, null]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(watchedCiHead(project.key, 'a')).toBeNull();
    resetRedMainWatchForTests();
    await watchCi(project, null, async () => { throw new Error('not asked'); });
    expect(watchedCiHead(project.key, 'a')).toBeNull();
  });

  it('does not bring an older green back for a main that turned red under the same key', async () => {
    world.branch = { sha: 'a', checks: 'failure' };
    await watchCi(project, null, async () => ({ state: green }));
    await watchCi(project, record({ 1: { conclusion: 'failure' } }), async () => ({ state: red }));
    resetRedMainWatchForTests();
    const read = vi.fn(async () => ({ state: red }));
    expect((await watchCi(project, null, read)).verdict.kind).toBe('red');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('never holds a merge, nor lets one through, by what was kept', async () => {
    await readsAfterRestart({ state: green });
    expect(heldRedCi(project, null)).toBeNull();
    resetRedMainWatchForTests();
    world.branch = { sha: 'a', checks: 'failure' };
    expect(await readsAfterRestart({ state: quietRed })).toBe(0);
    expect(heldRedCi(project, null)).toBeNull();
    // Once GitHub was asked, the red is known again.
    world.open = [{ key: { number: 9 }, updatedAt: 't', title: 'x' }];
    await watchCi(project, null, async () => ({ state: red }));
    expect(heldRedCi(project, null)?.verdict.kind).toBe('red');
  });
});

describe('watchCi (PAN-7396)', () => {
  it('reads a settled branch once in an hour, and again when its head or its checks move', async () => {
    const read = vi.fn(async () => ({ state: green }));
    await hour(read);
    expect(read).toHaveBeenCalledTimes(1);
    world.branch = { sha: 'b', checks: 'pending' };
    await watchCi(project, null, read);
    world.branch = { sha: 'b', checks: 'failure' };
    await watchCi(project, null, read);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('reads again while a run is unfinished, at most once in five minutes', async () => {
    const read = vi.fn(async () => ({ state: { ...green, unfinished: true } }));
    await hour(read);
    expect(read).toHaveBeenCalledTimes(60 * 60_000 / UNFINISHED_REREAD_MS);
  });

  it('of a project that rests, only when something moved (PAN-7684)', async () => {
    const read = vi.fn(async () => ({ state: { ...green, unfinished: true } }));
    await watchCi(project, null, read);
    setResting({ projects: ['overdeck'], repositories: [], linear: false }, 24 * 60 * 60_000);
    await hour(read);
    expect(read).toHaveBeenCalledTimes(1);
    world.branch = { sha: 'b', checks: 'failure' };
    await hour(read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  describe('while a run of main is unfinished (PAN-7530)', () => {
    const running: MainCiState = { ...green, unfinished: true, openSuites: ['1'] };
    const runs = { status: 'in_progress', conclusion: null };
    /** How often the patrol reads for `next`, after it read `state` beside `before`. */
    async function readsFor(state: MainCiState, before: Record_, next: Record_): Promise<number> {
      await watchCi(project, before, async () => ({ state }));
      const read = vi.fn(async () => ({ state }));
      await watchCi(project, next, read);
      return read.mock.calls.length;
    }

    it.each([
      ['the first entry, of the run itself', null, record({ 1: runs })],
      ['an entry of another run', record({ 1: runs }), record({ 1: runs, 2: { ...runs, status: 'queued' } })],
      ['another workflow that passed', record({ 1: runs }), record({ 1: runs, 2: { conclusion: 'success' } })],
      // PAN-7546: a webhook names no link, and at 01:24 on 2026-12-27 this entry counted as news once more.
      ['an entry that says something new beside one that had passed or failed before', record({ 1: runs, 2: { conclusion: 'success' }, 4: { conclusion: 'failure' } }), record({ 1: runs, 2: { conclusion: 'success' }, 3: runs, 4: { conclusion: 'failure' } })],
    ])('does not read for %s', async (_, before, next) => {
      expect(await readsFor(running, before, next)).toBe(0);
    });

    it.each([
      ['the run passed', record({ 1: { conclusion: 'success', htmlUrl: 'run-1' } })],
      ['the run failed', record({ 1: { conclusion: 'failure', htmlUrl: 'run-1' } })],
      ['another workflow failed', record({ 1: runs, 2: { conclusion: 'failure', htmlUrl: 'run-2' } })],
      ['the run passed, and the record has no link', record({ 1: { conclusion: 'success' } })],
      ['another commit runs', record({ 3: runs }, 'b')],
    ])('reads when %s', async (_, next) => {
      expect(await readsFor(running, record({ 1: runs }), next)).toBe(1);
    });

    it('reads for anything that ended when an open run names no suite', async () => {
      expect(await readsFor({ ...running, openSuites: [null] }, record({ 1: runs }), record({ 1: runs, 2: { conclusion: 'success' } }))).toBe(1);
    });

    it('reads for each change under a red', async () => {
      expect(await readsFor({ ...red, unfinished: true, openSuites: ['1'] }, record({ 1: runs }), record({ 1: runs, 2: runs }))).toBe(1);
    });
  });

  it('asks for a pulse, and nothing else, while the branch is not known', async () => {
    world.branch = null;
    const read = vi.fn(async () => ({ state: green }));
    expect((await watchCi(project, null, read)).verdict).toEqual({ kind: 'unknown' });
    expect(read).not.toHaveBeenCalled();
    expect(world.refresh).toHaveBeenCalledWith({ repository: 'o/r' });
  });

  it('keeps the last answer when a read is refused', async () => {
    await watchCi(project, null, async () => ({ state: red }));
    world.branch = { sha: 'c', checks: 'pending' };
    const refused = async () => ({ state: { ...green, verdict: { kind: 'unknown' as const } }, error: new NetworkPausedError('api.github.com', 'offline', 0) });
    expect((await watchCi(project, null, refused)).verdict.kind).toBe('red');
    expect(heldRedCi(project, null)).toBeNull();
  });

  it('holds a merge on a red that did not move, and never answers green', async () => {
    await watchCi(project, null, async () => ({ state: red }));
    expect(heldRedCi(project, null)?.verdict.kind).toBe('red');
    world.branch = { sha: 'c', checks: 'success' };
    expect(heldRedCi(project, null)).toBeNull();
    resetRedMainWatchForTests();
    await watchCi(project, null, async () => ({ state: green }));
    expect(heldRedCi(project, null)).toBeNull();
  });
});

describe('repairs of a red branch (PAN-7396)', () => {
  it('reads the repairs and the text again only when a pull request changed', async () => {
    world.open = [{ key: { number: 5 }, updatedAt: 't1', title: 'Repairs main' }];
    const found = [{ branch: 'feature/pan-5', number: 5, updatedAt: 't1' }];
    const repairs = vi.fn(async () => found);
    const text = vi.fn(async () => 'Repairs main');
    for (let look = 0; look < 10; look += 1) {
      expect(await watchRepairs('o/r', 7, repairs)).toEqual(found);
      expect(await watchPrText('o/r', 5, text)).toBe('Repairs main');
    }
    expect([repairs.mock.calls.length, text.mock.calls.length]).toEqual([1, 1]);
    world.open = [{ key: { number: 5 }, updatedAt: 't2', title: 'Repairs main' }];
    await watchRepairs('o/r', 7, repairs);
    await watchPrText('o/r', 5, text);
    expect([repairs.mock.calls.length, text.mock.calls.length]).toEqual([2, 2]);
  });
});
