/** PAN-7419, PAN-7442: what the pipeline gather knows survives a restart, and one question covers every repository that changed. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ graphql: vi.fn() }));
vi.mock('../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.graphql }));

import { noteIssueEvent, resetIssueEventsForTests } from '../github-state/issue-events.js';
import { setGitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';
import { KeptAnswers } from '../kept-answers.js';
import { setKnownClosedStore } from '../known-closed-issues.js';
import { isProvenComplete, setOpenIssueListStore } from '../open-issue-list.js';
import { enableIssueStateCache, listIssueStatesCached } from '../pipeline-membership-gather.js';
import { issueStatesPerChange, keepMembershipAnswers, membershipIssues, mergedHeadsPerChange, resetMembershipLocalForTests, UNKNOWN_CHANGE_MS, type MembershipRepository } from '../pipeline-membership-local.js';

let dir: string;
let now: number;
let changedAt: string;
let sha: string;
let kept: KeptAnswers<unknown>;
let unregister: () => void;
let repositories: MembershipRepository[];
const answer = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });

const startDashboard = () => {
  resetMembershipLocalForTests();
  keepMembershipAnswers(kept = new KeptAnswers('membership', { path: join(dir, 'kept.json'), now: () => now }), () => repositories);
};
const restart = async () => { await kept.flush(); startDashboard(); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'membership-kept-'));
  now = Date.parse('2026-12-26T20:00:00Z');
  changedAt = 'c1';
  sha = 's1';
  repositories = [];
  unregister = setGitHubLocalState({
    openPullRequests: () => answer([]), finishedPullRequests: () => answer([]), issuesChangedAt: () => answer(changedAt),
    defaultBranch: () => answer({ sha, checks: 'success' }), refresh: vi.fn(),
  } as unknown as GitHubLocalState);
  startDashboard();
});
afterEach(() => {
  unregister();
  keepMembershipAnswers(null);
  resetMembershipLocalForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe('after a restart', () => {
  it('the states of issues are in memory only: they are not written, and a record from before is removed, and nothing else (PAN-7640)', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'closed' as const })));
    kept.set('states:o/r', 'by-change', { stamp: 'c1', at: now, states: [[1, 'open']] });
    kept.set('heads:o/r', 'heads', { sha: 's1', at: now, merged: ['done'], not: [] });
    await restart();
    expect(kept.keys()).toEqual(['heads:o/r']);
    const states = issueStatesPerChange(read);
    expect(await states('O', 'R', [1, 2])).toEqual([{ number: 1, state: 'closed' }, { number: 2, state: 'closed' }]);
    await states('O', 'R', [1, 2, 3]);
    expect(read.mock.calls.map(([, , numbers]) => numbers)).toEqual([[1, 2], [3]]);
    await kept.flush();
    expect(new KeptAnswers('membership', { path: join(dir, 'kept.json'), now: () => now }).keys()).toEqual(['heads:o/r']);
  });

  it('hundreds of closed tickets are not asked about again, although one changed while Overdeck was down (PAN-7640)', async () => {
    const stored = new Map<string, unknown>();
    const store = { getStale: (_: string, key: string) => (stored.has(key) ? { data: structuredClone(stored.get(key)) } : null), set: (_: string, key: string, data: unknown) => { stored.set(key, structuredClone(data)); } };
    const closed = Array.from({ length: 300 }, (_, index) => index + 100);
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'closed' as const })));
    const gather = () => listIssueStatesCached('O', 'R', closed, issueStatesPerChange(read), Date.now(), { numbers: [1, 2], restsOnProven: true });
    let emptyMemory = enableIssueStateCache();
    setKnownClosedStore(store);
    try {
      expect(await gather()).toHaveLength(300);
      expect(read).toHaveBeenCalledTimes(1);
      await restart();
      emptyMemory();
      emptyMemory = enableIssueStateCache();
      setKnownClosedStore(store);
      changedAt = 'c2';
      expect(await gather()).toHaveLength(300);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      emptyMemory();
      setKnownClosedStore(null);
    }
  });

  it('a merged branch stays merged, and nothing is asked while the default branch is where it was', async () => {
    const read = vi.fn(async (_o: string, _r: string, heads: string[]) => heads.filter((head) => head === 'done'));
    const heads = mergedHeadsPerChange(read);
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    await restart();
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  describe('when the default branch moved while Overdeck was down', () => {
    const MINUTE = 60_000;
    const read = vi.fn(async (_o: string, _r: string, heads: string[]) => heads.filter((head) => head === 'done'));
    const heads = mergedHeadsPerChange(read);
    /** The newest merges, `[branch, ms]`, and whether there are more. */
    let merges: Array<[string, number]>;
    let more: boolean;
    const down = async () => {
      expect(await heads('O', 'R', ['done', 'open', 'later'])).toEqual(['done']);
      await restart();
      sha = 's2';
      now += 8 * 60 * MINUTE;
      vi.setSystemTime(now);
      read.mockClear();
    };
    beforeEach(() => {
      vi.useFakeTimers({ now });
      read.mockClear();
      merges = [];
      more = false;
      mocks.graphql.mockReset().mockImplementation(async () => ({ errors: [], data: { r0: {
        newest: { nodes: [] }, count: { totalCount: 0 }, issues: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        merged: { pageInfo: { hasNextPage: more }, nodes: merges.map(([headRefName, at]) => ({ headRefName, updatedAt: new Date(at).toISOString(), isCrossRepository: false })) },
      } } }));
    });
    afterEach(() => { vi.useRealTimers(); });

    it.each([['all there are', false], ['the 100 newest, back to before the last read', true]])('unmerged branches survive it when the newest merges are %s', async (_what, others) => {
      const readAt = now;
      await down();
      more = others;
      merges = [['later', now - MINUTE], ['elsewhere', readAt - 5 * MINUTE]];
      expect(await heads('O', 'R', ['done', 'open', 'later'])).toEqual(['done', 'later']);
      expect(read).not.toHaveBeenCalled();
      expect(mocks.graphql).toHaveBeenCalledTimes(1);
      await restart();
      // Kept as of that answer: the same default branch asks nothing.
      expect(await heads('O', 'R', ['done', 'open', 'later'])).toEqual(['done', 'later']);
      expect(mocks.graphql).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
    });

    it('they are asked for by name when the newest merges do not reach back that far', async () => {
      const readAt = now;
      await down();
      more = true;
      merges = [['later', now - MINUTE], ['elsewhere', readAt - 5 * MINUTE + 1]];
      expect(await heads('O', 'R', ['done', 'open', 'later'])).toEqual(['done', 'later']);
      expect(read.mock.calls.map(([, , names]) => names)).toEqual([['open']]);
    });

    it('and when the question fails, or the record is from before the update', async () => {
      await down();
      mocks.graphql.mockRejectedValueOnce(new Error('HTTP 502'));
      expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
      expect(read.mock.calls.map(([, , names]) => names)).toEqual([['open']]);
      kept.set('heads:o/r', 'heads', { sha: 's1', merged: ['done'], not: ['open'] });
      await restart();
      mocks.graphql.mockClear();
      expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
      expect(read).toHaveBeenCalledTimes(2);
      expect(mocks.graphql).not.toHaveBeenCalled();
    });
  });

});

describe('the issue lists', () => {
  interface Simulated { changedAt: string; issues: Array<{ number: number; state: 'OPEN' | 'CLOSED'; labels: string[] }> }
  const github = new Map<string, Simulated>();
  const rows = new Map<string, unknown>();
  /** The repositories of every request. */
  const requests: string[][] = [];
  const connection = (issues: Simulated['issues']) => ({
    totalCount: issues.length, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: issues.map(({ number, state, labels }) => ({ number, state, labels: { nodes: labels.map((name) => ({ name })) } })),
  });
  const life = () => {
    startDashboard();
    setOpenIssueListStore({ getStale: (_tracker, key) => (rows.has(key) ? { data: rows.get(key) } : null), set: (_tracker, key, data) => void rows.set(key, structuredClone(data)) });
  };
  const list = async (repo: string) => {
    const { open, phaseLabeled } = await membershipIssues('O', repo);
    return { open: open.map(({ number }) => number), phase: phaseLabeled.map(({ number }) => number), proven: isProvenComplete(open) };
  };

  beforeEach(() => {
    vi.useFakeTimers({ now });
    github.clear();
    rows.clear();
    requests.length = 0;
    for (const repo of ['a', 'b', 'c']) github.set(`O/${repo}`, { changedAt: '2026-12-26T19:00:00Z', issues: [{ number: 1, state: 'OPEN', labels: ['in-review'] }, { number: 2, state: 'OPEN', labels: [] }] });
    repositories = [...['O/a', 'O/b', 'O/c'].map((repository) => ({ repository, issues: true })), { repository: 'O/tickets-elsewhere', issues: false }];
    unregister();
    unregister = setGitHubLocalState({
      openPullRequests: (name: string) => (github.has(name) ? answer([]) : null), finishedPullRequests: () => answer([]),
      issuesChangedAt: (name: string) => { const at = github.get(name)?.changedAt; return at ? answer(at) : null; },
      defaultBranch: () => null, refresh: vi.fn(),
    } as unknown as GitHubLocalState);
    mocks.graphql.mockReset().mockImplementation(async (query: string) => {
      const targets = [...query.matchAll(/^(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)/gm)].map(([, alias, owner, name]) => ({ alias: alias!, name: `${owner}/${name}` }));
      requests.push(targets.map(({ name }) => name));
      return { errors: [], data: Object.fromEntries(targets.map(({ alias, name }) => {
        const { changedAt: at, issues } = github.get(name)!;
        return [alias, {
          newest: { nodes: at ? [{ updatedAt: at }] : [] }, count: { totalCount: issues.filter(({ state }) => state === 'OPEN').length },
          issues: connection(query.includes('states:OPEN,first') ? issues.filter(({ state }) => state === 'OPEN') : issues),
          labelled: connection(issues.filter(({ labels }) => labels.length > 0)), merged: { pageInfo: { hasNextPage: false }, nodes: [] },
        }];
      })) };
    });
    life();
  });
  afterEach(() => { setOpenIssueListStore(null); vi.useRealTimers(); });

  describe('with the tickets that events brought (PAN-7574)', () => {
    const MINUTE = 60_000;
    /** GitHub changes a ticket. `lost`: its event never comes. */
    const change = (number: number, labels: string[], options: { lost?: boolean; state?: 'OPEN' | 'CLOSED' } = {}) => {
      const { state = 'OPEN', lost = false } = options;
      const repository = github.get('O/a')!;
      const updated_at = new Date().toISOString();
      repository.issues = [...repository.issues.filter((issue) => issue.number !== number), { number, state, labels }];
      repository.changedAt = updated_at;
      if (!lost) noteIssueEvent('O/a', { number, updated_at, state: state.toLowerCase(), labels: labels.map((name) => ({ name })) }, false);
    };
    beforeEach(async () => {
      resetIssueEventsForTests();
      life();
      await list('a');
      requests.length = 0;
      await vi.advanceTimersByTimeAsync(MINUTE);
    });
    afterEach(() => { vi.useRealTimers(); });

    it('has their labels and states without a question, and does not call the list complete', async () => {
      change(2, ['in-review']);
      change(3, []);
      change(1, ['in-review'], { state: 'CLOSED' });
      expect(await list('a')).toEqual({ open: [2, 3], phase: [2, 1], proven: false });
      expect(requests).toEqual([]);
    });

    it('asks 15 minutes after the first one, and then has what got lost as well', async () => {
      change(4, ['in-review'], { lost: true });
      for (let minute = 0; minute < 15; minute += 1) {
        change(3, [`label-${minute}`]);
        expect((await list('a')).open).not.toContain(4);
        await vi.advanceTimersByTimeAsync(MINUTE);
      }
      expect(requests).toEqual([]);
      change(3, ['last']);
      expect(await list('a')).toMatchObject({ phase: expect.arrayContaining([4]), proven: true });
      expect(requests).toHaveLength(1);
    });

    it('asks at once for what no event brought', async () => {
      change(4, ['in-review'], { lost: true });
      expect((await list('a')).phase).toContain(4);
      expect(requests).toHaveLength(1);
    });

    it('the states of issues follow the same rule, and a restart does not take them for confirmed', async () => {
      const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'open' as const })));
      const states = issueStatesPerChange(read);
      await states('O', 'a', [1, 2]);
      await vi.advanceTimersByTimeAsync(MINUTE);
      change(2, [], { lost: true, state: 'CLOSED' });
      change(1, [], { state: 'CLOSED' });
      expect(await states('O', 'a', [1, 2])).toEqual([{ number: 1, state: 'closed' }, { number: 2, state: 'open' }]);
      expect(read).toHaveBeenCalledTimes(1);
      now = Date.now();
      await kept.flush();
      life();
      resetIssueEventsForTests();
      read.mockImplementation(async (_o, _r, numbers) => numbers.map((number) => ({ number, state: 'closed' as never })));
      expect(await issueStatesPerChange(read)('O', 'a', [1, 2])).toEqual([{ number: 1, state: 'closed' }, { number: 2, state: 'closed' }]);
    });
  });

  it('of all repositories come from one question, and after a restart from none', async () => {
    for (const repo of ['a', 'b', 'c']) expect(await list(repo)).toEqual({ open: [1, 2], phase: [1], proven: true });
    expect(requests).toEqual([['O/a', 'O/b', 'O/c']]);
    expect(mocks.graphql).toHaveBeenCalledWith(expect.any(String), {}, { caller: 'pipeline-membership' });
    life();
    for (const repo of ['a', 'b', 'c']) expect(await list(repo)).toEqual({ open: [1, 2], phase: [1], proven: true });
    expect(requests).toHaveLength(1);
  });

  it('are asked for again only where an issue changed, by whoever is gathered first', async () => {
    await list('a');
    await list('b');
    await list('c');
    vi.advanceTimersByTime(60_000);
    github.set('O/b', { changedAt: '2026-12-26T20:01:00Z', issues: [{ number: 1, state: 'CLOSED', labels: ['in-review'] }, { number: 2, state: 'OPEN', labels: ['planning'] }] });
    github.get('O/c')!.changedAt = '2026-12-26T20:01:00Z';
    expect(await list('a')).toMatchObject({ open: [1, 2] });
    expect(requests).toHaveLength(1);
    await list('c');
    expect(await list('b')).toEqual({ open: [2], phase: [2, 1], proven: true });
    expect(requests.slice(1).map((names) => names.sort())).toEqual([['O/b', 'O/c']]);
  });

  it('name the issues that closed, so an issue that closed is not asked for by number', async () => {
    const stop = enableIssueStateCache();
    const closed = new Map<string, unknown>();
    setKnownClosedStore({ getStale: (_tracker, key) => (closed.has(key) ? { data: closed.get(key) } : null), set: (_tracker, key, data) => void closed.set(key, data) });
    try {
      await list('a');
      github.set('O/a', { changedAt: '2026-12-26T20:01:00Z', issues: [{ number: 1, state: 'CLOSED', labels: [] }, { number: 2, state: 'OPEN', labels: [] }] });
      const { open } = await membershipIssues('O', 'a');
      const byNumber = vi.fn(async () => []);
      expect(await listIssueStatesCached('O', 'a', [1], byNumber, undefined, { numbers: open.map(({ number }) => number), restsOnProven: isProvenComplete(open) })).toEqual([{ number: 1, state: 'closed' }]);
      expect(byNumber).not.toHaveBeenCalled();
    } finally {
      stop();
      setKnownClosedStore(null);
    }
  });

  it('are not known while the state does not know the repository, and nothing is asked', async () => {
    github.delete('O/a');
    await expect(list('a')).rejects.toThrow('not known yet');
    expect(requests).toEqual([]);
  });

  it('are asked for again after a while when GitHub never says when the issues changed', async () => {
    repositories = [];
    github.get('O/a')!.changedAt = '';
    await list('a');
    vi.advanceTimersByTime(60_000);
    await list('a');
    expect(requests).toHaveLength(1);
    vi.advanceTimersByTime(UNKNOWN_CHANGE_MS);
    await list('a');
    expect(requests).toHaveLength(2);
  });
});

describe('the states of issues after a change of another one (PAN-7496)', () => {
  const forty = Array.from({ length: 40 }, (_, index) => index + 1);
  const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'open' as 'open' | 'closed' })));
  const states = issueStatesPerChange(read);
  /** The question of the gather for its issue lists; GitHub answers with these rows. */
  const gather = async (rows: Array<{ number: number; state: 'OPEN' | 'CLOSED' }>, open = 40) => {
    mocks.graphql.mockResolvedValueOnce({ errors: [], data: { r0: {
      newest: { nodes: [] }, count: { totalCount: open }, merged: { pageInfo: { hasNextPage: false }, nodes: [] },
      issues: { totalCount: rows.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: rows.map((row) => ({ ...row, labels: { nodes: [] } })) },
      labelled: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    } } });
    await membershipIssues('O', 'R');
  };
  const later = () => { now += 10 * 60_000; vi.setSystemTime(now); };
  const stored = new Map<string, unknown>();

  beforeEach(async () => {
    vi.useFakeTimers({ now });
    stored.clear();
    setOpenIssueListStore({ getStale: (_, key) => (stored.has(key) ? { data: structuredClone(stored.get(key)) } : null), set: (_, key, data) => { stored.set(key, structuredClone(data)); } });
    read.mockClear();
    mocks.graphql.mockReset();
    await gather(forty.map((number) => ({ number, state: 'OPEN' as const })));
    await states('O', 'R', forty);
    read.mockClear();
    later();
  });
  afterEach(() => { setOpenIssueListStore(null); vi.useRealTimers(); });

  const closed = (answers: Array<{ number: number; state: string }>) => answers.filter(({ state }) => state === 'closed').map(({ number }) => number);

  it('only the changed one is new, and one that was not known is asked for', async () => {
    changedAt = 'c2';
    await gather([{ number: 7, state: 'CLOSED' }], 39);
    expect(closed(await states('O', 'R', forty))).toEqual([7]);
    expect(read).not.toHaveBeenCalled();
    await states('O', 'R', [...forty, 41]);
    expect(read.mock.calls.map(([, , numbers]) => numbers)).toEqual([[41]]);
  });

  it('all are read when nobody knows what changed, or the changes are older than the last one', async () => {
    changedAt = 'c2';
    await states('O', 'R', forty);
    expect(read).toHaveBeenLastCalledWith('O', 'R', forty);
    later();
    changedAt = 'c3';
    await gather([{ number: 7, state: 'CLOSED' }], 39);
    changedAt = 'c4';
    read.mockClear();
    await states('O', 'R', forty);
    expect(read).toHaveBeenLastCalledWith('O', 'R', forty);
  });
});

describe('only what GitHub answered is kept', () => {
  it('a number that GitHub did not name is not asked for again until a ticket changes', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.filter((number) => number === 1).map((number) => ({ number, state: 'closed' as const })));
    const states = issueStatesPerChange(read);
    expect(await states('O', 'R', [1, 2])).toEqual([{ number: 1, state: 'closed' }]);
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenCalledTimes(1);
    changedAt = 'c2';
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenLastCalledWith('O', 'R', [1, 2]);
  });

  it('nothing is kept of a read that failed, or while the repository is not known', async () => {
    const states = issueStatesPerChange(vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ number: 1, state: 'open' }]));
    await expect(states('O', 'R', [1])).rejects.toThrow('offline');
    await restart();
    expect(await states('O', 'R', [1])).toEqual([{ number: 1, state: 'open' }]);
    unregister();
    unregister = setGitHubLocalState({ openPullRequests: () => null, finishedPullRequests: () => null, issuesChangedAt: () => null, defaultBranch: () => null, refresh: vi.fn() } as unknown as GitHubLocalState);
    await expect(states('O', 'R', [2])).rejects.toThrow('not known yet');
    await expect(mergedHeadsPerChange(async () => [])('O', 'R', ['x'])).rejects.toThrow('not known yet');
    await kept.flush();
    expect(new KeptAnswers('membership', { path: join(dir, 'kept.json'), now: () => now }).get('heads:o/r', 'heads')).toBeNull();
  });
});
