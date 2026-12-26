import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MainCiState } from '../../../../lib/ci/red-main.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { UNFINISHED_REREAD_MS, heldRedCi, keepWatchedCi, resetRedMainWatchForTests, watchCi, watchPrText, watchRepairBranches } from '../red-main-watch.js';

const project = { key: 'overdeck', repo: 'o/r' };
const green: MainCiState = { verdict: { kind: 'green', sha: 'a' }, recovered: [], settled: [], unfinished: false };
const red = { verdict: { kind: 'red', sha: 'b', runId: 7, quiet: false }, recovered: [], settled: [], unfinished: false } as unknown as MainCiState;

const world = { branch: { sha: 'a', checks: 'success' } as { sha: string; checks: string } | null, open: [] as Array<{ key: { number: number }; updatedAt: string; title: string }>, refresh: vi.fn(async () => undefined) };
const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
let unregister: () => void;

beforeEach(() => {
  vi.useFakeTimers();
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
afterEach(() => { unregister(); vi.useRealTimers(); });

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
    keepWatchedCi({ get: (key, mark) => (entries.get(key)?.mark === mark ? entries.get(key)! : null), set: (key, mark, value) => void entries.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: Date.now() }), delete: (key) => void entries.delete(key) });
  });
  afterEach(() => keepWatchedCi(null));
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
    expect(await readsAfterRestart({ state: { ...green, verdict: { kind: 'unknown' } }, error: new Error('gh: Not Found (HTTP 404)') })).toBe(0);
  });

  it('reads it when the branch moved meanwhile', async () => {
    expect(await readsAfterRestart({ state: green }, () => { world.branch = { sha: 'b', checks: 'success' }; })).toBe(1);
  });

  it.each([
    ['red', { state: red }], ['unfinished', { state: { ...green, unfinished: true } }],
    ['recovered', { state: { ...green, recovered: [{ id: 1 }] } as unknown as MainCiState }],
    ['refused', { state: { ...green, verdict: { kind: 'unknown' as const } }, error: new NetworkPausedError('api.github.com', 'offline', 0) }],
  ])('reads one that was %s', async (_, first) => {
    expect(await readsAfterRestart(first)).toBeGreaterThanOrEqual(1);
  });

  it('does not bring an older green back for a main that turned red under the same key', async () => {
    world.branch = { sha: 'a', checks: 'failure' };
    const record = (id: number) => ({ headSha: 'a', suites: { [id]: { status: 'completed', conclusion: 'success' } } }) as unknown as Parameters<typeof watchCi>[1];
    await watchCi(project, null, async () => ({ state: green }));
    await watchCi(project, record(1), async () => ({ state: red }));
    resetRedMainWatchForTests();
    const read = vi.fn(async () => ({ state: red }));
    expect((await watchCi(project, null, read)).verdict.kind).toBe('red');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('never holds a merge, nor lets one through, by what was kept', async () => {
    await readsAfterRestart({ state: green });
    expect(heldRedCi(project, null)).toBeNull();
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
    const branches = vi.fn(async () => ['feature/pan-5']);
    const text = vi.fn(async () => 'Repairs main');
    for (let look = 0; look < 10; look += 1) {
      expect(await watchRepairBranches('o/r', 7, branches)).toEqual(['feature/pan-5']);
      expect(await watchPrText('o/r', 5, text)).toBe('Repairs main');
    }
    expect([branches.mock.calls.length, text.mock.calls.length]).toEqual([1, 1]);
    world.open = [{ key: { number: 5 }, updatedAt: 't2', title: 'Repairs main' }];
    await watchRepairBranches('o/r', 7, branches);
    await watchPrText('o/r', 5, text);
    expect([branches.mock.calls.length, text.mock.calls.length]).toEqual([2, 2]);
  });
});
