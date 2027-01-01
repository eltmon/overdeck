/** PAN-5972: branch questions are asked again only after a ref changed. Real git, no network. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadProjectBranchSnapshot } from '../../../dashboard/server/services/project-branches.js';
import { _resetFeatureBranchCacheForTests, FEATURE_BRANCH_CACHE_TTL_MS, readFeatureBranchesCached } from '../../overdeck/feature-branch-cache.js';
import { gatherProjectLensSignals, type PipelineMembershipGatherDeps } from '../../pipeline-membership-gather.js';
import { createRefStoreMemo, REF_ANSWER_MAX_AGE_MS } from '../ref-store-memo.js';

let root: string;
let repo: string;
/** How far the clock runs ahead of the real one: a ref store that changed just now is never trusted. */
let ahead: number;
const realNow = Date.now;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  ahead = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-')));
  repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'branch', 'feature/pan-1');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const listing = () => Promise.resolve(git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes'));

describe('createRefStoreMemo', () => {
  it('asks once while no branch moves, and keeps each question apart', async () => {
    const memo = createRefStoreMemo<string>();
    const load = vi.fn(listing);
    const first = await memo(repo, 'a', load);
    expect(await memo(repo, 'a', load)).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
    await memo(repo, 'b', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('sees a branch in any folder of origin only with everyOriginBranch (PAN-8314)', async () => {
    const [issueBranches, everyBranch] = [createRefStoreMemo<string>(), createRefStoreMemo<string>({ everyOriginBranch: true })];
    git(repo, 'update-ref', 'refs/remotes/origin/fix/pan-1/a', 'HEAD');
    const before = [await issueBranches(repo, 'a', listing), await everyBranch(repo, 'a', listing)];
    git(repo, 'update-ref', 'refs/remotes/origin/fix/pan-1/b', 'HEAD');
    expect(await issueBranches(repo, 'a', listing)).toBe(before[0]);
    expect(await everyBranch(repo, 'a', listing)).toContain('refs/remotes/origin/fix/pan-1/b');
  });

  it.each<[string, () => void]>([
    ['a commit on main', () => git(repo, 'commit', '-q', '--allow-empty', '-m', 'next')],
    ['a commit in a linked worktree', () => {
      git(repo, 'worktree', 'add', '-q', join(root, 'wt'), 'feature/pan-1');
      git(join(root, 'wt'), 'commit', '-q', '--allow-empty', '-m', 'work');
    }],
    ['a new branch in a folder that did not exist', () => git(repo, 'branch', 'strike/pan-2')],
    ['a deleted branch', () => git(repo, 'branch', '-D', 'feature/pan-1')],
    ['a fetched branch', () => git(repo, 'update-ref', 'refs/remotes/origin/feature/pan-1', 'HEAD')],
    ['a change of a packed branch', () => {
      git(repo, 'pack-refs', '--all');
      git(repo, 'branch', '-D', 'feature/pan-1');
    }],
    ['a commit on a branch two folders down', () => {
      git(repo, 'switch', '-q', '-c', 'feature/a/b/c');
      git(repo, 'switch', '-q', 'main');
    }],
  ])('asks again after %s', async (_name, change) => {
    const memo = createRefStoreMemo<string>();
    const before = await memo(repo, 'a', listing);
    change();
    const after = await memo(repo, 'a', listing);
    expect(after).not.toBe(before);
    expect(after).toBe(await listing());
  });

  it('asks again after the age limit', async () => {
    const memo = createRefStoreMemo<string>();
    const load = vi.fn(listing);
    await memo(repo, 'a', load);
    ahead += REF_ANSWER_MAX_AGE_MS - 60_000;
    await memo(repo, 'a', load);
    expect(load).toHaveBeenCalledTimes(1);
    ahead += 60_000;
    await memo(repo, 'a', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps nothing from a ref store that changed just now, from a folder that is no repository, or that `keep` refuses', async () => {
    const load = vi.fn(listing);
    ahead = 0;
    git(repo, 'branch', 'feature/pan-3');
    const memo = createRefStoreMemo<string>();
    await memo(repo, 'a', load);
    await memo(repo, 'a', load);
    expect(load).toHaveBeenCalledTimes(2);

    ahead = 10_000;
    await memo(root, 'a', load);
    await memo(root, 'a', load);
    expect(load).toHaveBeenCalledTimes(4);

    const refusing = createRefStoreMemo<string>({ keep: () => false });
    await refusing(repo, 'a', load);
    await refusing(repo, 'a', load);
    expect(load).toHaveBeenCalledTimes(6);
  });
});

describe('the readers that keep their answers', () => {
  let starts = 0;
  const count = (): void => { starts += 1; };
  /** Child processes `read` started. */
  async function startsOf(read: () => Promise<unknown>): Promise<number> {
    starts = 0;
    subscribe('child_process', count);
    try {
      await read();
    } finally {
      unsubscribe('child_process', count);
    }
    return starts;
  }

  it('the feature-branch map lists again only after a commit, past its 5 s', async () => {
    _resetFeatureBranchCacheForTests();
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    const read = () => readFeatureBranchesCached(repo);
    expect(await startsOf(read)).toBeGreaterThan(0);
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect(await startsOf(read)).toBe(0);
    expect((await read()).get('feature/pan-1')?.aheadOfMain).toBe(0);

    git(repo, 'switch', '-q', 'feature/pan-1');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'work');
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect((await read()).get('feature/pan-1')?.aheadOfMain).toBe(1);
  });

  it('the feature-branch map asks again when git did not start, and not when it refused', async () => {
    _resetFeatureBranchCacheForTests();
    const read = () => readFeatureBranchesCached(repo);
    expect((await read()).size).toBe(0); // no origin/main: git refuses
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect(await startsOf(read)).toBe(0);

    git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    const path = process.env.PATH;
    vi.stubEnv('PATH', root);
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect((await read()).size).toBe(0);
    vi.stubEnv('PATH', path);
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect([...(await read()).keys()]).toEqual(['feature/pan-1']);
  });

  it('the feature-branch map sees a nested branch move at once', async () => {
    _resetFeatureBranchCacheForTests();
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(repo, 'switch', '-q', '-c', 'feature/a/b');
    expect((await readFeatureBranchesCached(repo)).get('feature/a/b')?.aheadOfMain).toBe(0);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'work');
    ahead += FEATURE_BRANCH_CACHE_TTL_MS;
    expect((await readFeatureBranchesCached(repo)).get('feature/a/b')?.aheadOfMain).toBe(1);
  });

  it('the resource discovery listing starts git for the first refresh only', async () => {
    const read = () => loadProjectBranchSnapshot(repo);
    expect(await startsOf(read)).toBe(2);
    ahead += 10 * 60_000; // refreshes are a minute or more apart
    expect(await startsOf(read)).toBe(0);
    expect((await read()).local).toEqual(['feature/pan-1']);
  });

  it('the membership gather reads the refs once, and always when the default branch is in a folder', async () => {
    const run = vi.fn(async (_command: string, args: string[], cwd?: string) => git(cwd!, ...args));
    const deps: PipelineMembershipGatherDeps = {
      listOpenIssues: async () => [], listPhaseLabeledIssues: async () => [], listOpenPullRequests: async () => [],
      listOpenMergeRequests: async () => [], listMergedPullRequestHeads: async () => [], listMergedMergeRequestHeads: async () => [],
      listIssueStates: async () => [], listTrackerIssues: async () => [], listSpecIssueIds: async () => [], run,
    };
    const project = { name: 'p', path: repo, issue_prefix: 'PAN', github_repo: 'o/r' };
    await gatherProjectLensSignals(project, deps);
    const once = run.mock.calls.length;
    expect(once).toBeGreaterThan(3);
    ahead += 5 * 60_000; // the time between two gathers
    await gatherProjectLensSignals(project, deps);
    expect(run).toHaveBeenCalledTimes(once);

    git(repo, 'branch', 'release/next');
    const nested = { ...project, workspace: { default_branch: 'release/next' } };
    run.mockClear();
    await gatherProjectLensSignals(nested, deps);
    const nestedCalls = run.mock.calls.length;
    await gatherProjectLensSignals(nested, deps);
    expect(run).toHaveBeenCalledTimes(2 * nestedCalls);
  });
});
