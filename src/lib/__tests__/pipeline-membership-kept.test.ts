/** PAN-7419, PAN-7442: what the pipeline gather knows survives a restart, and one question covers every repository that changed. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ graphql: vi.fn() }));
vi.mock('../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.graphql }));

import { setGitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';
import { KeptAnswers } from '../kept-answers.js';
import { isProvenComplete, setOpenIssueListStore } from '../open-issue-list.js';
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
  it('the states of issues are asked again after a change, all of them', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'closed' as const })));
    const states = issueStatesPerChange(read);
    await states('O', 'R', [1, 2]);
    await restart();
    expect(await states('O', 'R', [1, 2, 3])).toHaveLength(3);
    expect(read.mock.calls.map(([, , numbers]) => numbers)).toEqual([[1, 2], [3]]);
    changedAt = 'c2';
    await restart();
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenLastCalledWith('O', 'R', [1, 2]);
  });

  it('a merged branch stays merged; one that was not is asked about again once the default branch moved', async () => {
    const read = vi.fn(async (_o: string, _r: string, heads: string[]) => heads.filter((head) => head === 'done'));
    const heads = mergedHeadsPerChange(read);
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    await restart();
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    expect(read).toHaveBeenCalledTimes(1);
    await restart();
    sha = 's2';
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    expect(read).toHaveBeenLastCalledWith('O', 'R', ['open']);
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

describe('only what GitHub answered is kept', () => {
  it('a state that GitHub did not give is asked for again after a restart', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.filter((number) => number === 1).map((number) => ({ number, state: 'closed' as const })));
    const states = issueStatesPerChange(read);
    expect(await states('O', 'R', [1, 2])).toEqual([{ number: 1, state: 'closed' }]);
    await restart();
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenLastCalledWith('O', 'R', [2]);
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
