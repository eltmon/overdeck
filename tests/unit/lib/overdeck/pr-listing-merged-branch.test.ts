/**
 * `readMergedPullRequestForBranch` (PAN-5310): the per-branch merged-PR read
 * for an issue older than the closed listing's ~100-row window reaches. A row
 * is kept for the process lifetime; a failed read is not kept, so the next
 * call tries `gh` again. PAN-7464: a row survives a restart, for 7 days at
 * most. PAN-7749: "none" does too, until something can have changed it.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), repositoryOf: vi.fn((_path: string): string | null => null), branch: vi.fn((): unknown => null), period: vi.fn((): number | null => null) }));

vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({
  runGh: mocks.runGh,
}));

vi.mock('../../../../src/lib/overdeck/pr-cache-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/overdeck/pr-cache-policy.js')>();
  return { ...actual, shouldListPullRequests: async () => true };
});

// The repository a listing names is covered in pr-listing-repo.test.ts (PAN-6813).
vi.mock('../../../../src/lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async (path: string) => mocks.repositoryOf(path) }));
vi.mock('../../../../src/lib/github-quota/budget-link.js', () => ({ serverGitHubBudget: () => ({ period: () => mocks.period() }) }));
vi.mock('../../../../src/lib/overdeck/feature-branch-cache.js', () => ({ readFeatureBranchCached: async () => mocks.branch() }));

import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../../../src/lib/github-state/local-state.js';
import { flushKeptAnswers, KEPT_MAX_AGE_MS, KeptAnswers } from '../../../../src/lib/kept-answers.js';
import {
  keepMergedPullRequestsOfBranches,
  readMergedPullRequestForBranch,
  resetMergedPullRequestCacheForTests,
} from '../../../../src/lib/overdeck/pr-listing.js';

describe('readMergedPullRequestForBranch (PAN-5310)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.runGh.mockReset();
    resetMergedPullRequestCacheForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('runs gh once for a branch and memoizes the row (ac3)', async () => {
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify([{ number: 9, url: 'https://github.com/o/r/pull/9', isCrossRepository: false }]) });

    const first = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-1');
    const second = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-1');

    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(mocks.runGh).toHaveBeenCalledWith(
      ['pr', 'list', '--state', 'merged', '--head', 'feature/pan-1', '--limit', '30', '--json', expect.any(String)],
      expect.objectContaining({ caller: 'pr-cache', cwd: '/repos/overdeck' }),
    );
    expect(first).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9', isCrossRepository: false });
    expect(second).toBe(first);
  });

  it('skips a fork PR listed first (PAN-6285)', async () => {
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify([{ number: 10, isCrossRepository: true }, { number: 9, isCrossRepository: false }]) });
    await expect(readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-4')).resolves.toMatchObject({ number: 9 });
  });

  it('memoizes an empty answer as null without a second gh call (ac3)', async () => {
    mocks.runGh.mockResolvedValue({ stdout: '[]' });

    const first = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-2');
    const second = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-2');

    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(first).toBeNull();
    expect(second).toBeNull();
  });

  describe('over a restart (PAN-7464)', () => {
    let dir: string;
    let now: number;
    const read = () => readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-5');
    const start = () => {
      resetMergedPullRequestCacheForTests();
      keepMergedPullRequestsOfBranches(new KeptAnswers('pull-requests', { path: join(dir, 'kept.json'), now: () => now }));
    };

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'merged-branch-'));
      now = Date.parse('2026-12-27T12:00:00Z');
      start();
    });
    afterEach(async () => {
      await flushKeptAnswers();
      keepMergedPullRequestsOfBranches(null);
      await rm(dir, { recursive: true, force: true });
    });

    it('a pull request is not asked for again', async () => {
      mocks.runGh.mockResolvedValue({ stdout: JSON.stringify([{ number: 9, isCrossRepository: false }]) });
      await read();
      await flushKeptAnswers();
      start();
      expect(await read()).toMatchObject({ number: 9 });
      expect(mocks.runGh).toHaveBeenCalledTimes(1);
    });

    it('without a local GitHub state none is asked for again, because the branch can be merged later (PAN-7646)', async () => {
      mocks.runGh.mockResolvedValueOnce({ stdout: '[]' }).mockResolvedValueOnce({ stdout: '[{"number":9,"isCrossRepository":false}]' });
      expect(await read()).toBeNull();
      await flushKeptAnswers();
      start();
      expect(await read()).toMatchObject({ number: 9 });
    });

    it('a none that an earlier version kept is not believed (PAN-7646)', async () => {
      const store = new KeptAnswers<unknown>('pull-requests', { path: join(dir, 'kept.json'), now: () => now });
      store.set('merged:/repos/overdeck\0feature/pan-5', 'merged', { row: null });
      await store.flush();
      start();
      mocks.runGh.mockResolvedValue({ stdout: '[{"number":9,"isCrossRepository":false}]' });
      expect(await read()).toMatchObject({ number: 9 });
    });

    it('a failed read is asked for again', async () => {
      mocks.runGh.mockRejectedValueOnce(new Error('HTTP 504')).mockResolvedValueOnce({ stdout: '[{"number":9,"isCrossRepository":false}]' });
      expect(await read()).toBeNull();
      await flushKeptAnswers();
      start();
      expect(await read()).toMatchObject({ number: 9 });
    });

    it('an answer older than 7 days is asked for again', async () => {
      mocks.runGh.mockResolvedValue({ stdout: '[{"number":9,"isCrossRepository":false}]' });
      await read();
      await flushKeptAnswers();
      now += KEPT_MAX_AGE_MS + 1;
      start();
      await read();
      expect(mocks.runGh).toHaveBeenCalledTimes(2);
    });
  });

  describe('how long "none" stands (PAN-7749)', () => {
    const HOUR = 60 * 60_000;
    const NOW = Date.parse('2026-12-28T02:00:00Z');
    const BRANCH = 'feature/pan-5';
    const iso = (ms: number) => new Date(ms).toISOString();
    const finished = (number: number, changed: number, facts: Partial<LocalPullRequest> = {}) => ({
      key: { host: 'github.com', repository: 'o/web', number }, state: 'merged', title: `#${number}`, headBranch: `feature/pan-${1_000 + number}`, headSha: 'a', baseBranch: 'main',
      fromFork: false, isDraft: false, author: 'octo', updatedAt: iso(changed), mergedAt: iso(changed), closedAt: iso(changed), changedAt: changed, mergeCommitSha: 'm', mergeable: null, checkRows: [], ...facts,
    }) as unknown as LocalPullRequest;
    /** As many as the first pulse brings, all from before. */
    const older = Array.from({ length: 30 }, (_, i) => finished(100 + i, NOW - (10 + i) * HOUR));

    let dir: string;
    let ticket: string | null;
    let lists: Record<string, LocalPullRequest[] | null>;
    let withdraw: () => void;
    const read = (path = '/repos/web', branch = BRANCH) => readMergedPullRequestForBranch(path, branch);
    const asked = () => mocks.runGh.mock.calls.length;
    const start = () => {
      resetMergedPullRequestCacheForTests();
      keepMergedPullRequestsOfBranches(new KeptAnswers('pull-requests', { path: join(dir, 'kept.json') }), () => ticket);
    };
    const restart = async () => {
      await flushKeptAnswers();
      start();
    };
    const later = (ms: number) => { vi.setSystemTime(Date.now() + ms); }; // wall-clock-ok: the faked clock

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW });
      dir = await mkdtemp(join(tmpdir(), 'no-merged-'));
      ticket = 'then';
      lists = { 'o/web': older, 'o/api': [] };
      mocks.runGh.mockResolvedValue({ stdout: '[]' });
      mocks.repositoryOf.mockImplementation((path) => path.replace('/repos/', 'o/'));
      mocks.branch.mockReturnValue({ committedAt: iso(NOW - HOUR), aheadOfMain: 3 });
      withdraw = setGitHubLocalState({
        finishedPullRequests: (repository) => (lists[repository] ? { value: lists[repository], confirmedAt: Date.now(), restored: false } : null), // wall-clock-ok: the faked clock
      } as GitHubLocalState);
      start();
      expect(await read()).toBeNull();
      expect(asked()).toBe(1);
    });
    afterEach(async () => {
      await flushKeptAnswers();
      withdraw();
      keepMergedPullRequestsOfBranches(null);
      mocks.repositoryOf.mockReset().mockReturnValue(null);
      mocks.branch.mockReset().mockReturnValue(null);
      mocks.period.mockReset().mockReturnValue(null);
      vi.useRealTimers();
      await rm(dir, { recursive: true, force: true });
    });

    it('is not asked for again while nothing changed, over two restarts', async () => {
      for (let life = 0; life < 2; life += 1) {
        await restart();
        later(5 * HOUR);
        expect([await read(), await read()]).toEqual([null, null]);
      }
      expect(asked()).toBe(1);
    });

    it.each([
      ['the ticket changes', () => { ticket = 'now'; }],
      ['the branch has a new commit', () => { mocks.branch.mockReturnValue({ committedAt: iso(NOW), aheadOfMain: 4 }); }],
      ['24 hours are over', () => { later(24 * HOUR); }],
      ['the checkout names another repository', () => { mocks.repositoryOf.mockReturnValue('o/api'); }],
    ])('ends when %s, in the process and over a restart, and once', async (_what, change) => {
      change();
      await read();
      await read();
      expect(asked()).toBe(2);
      resetMergedPullRequestCacheForTests();
      await read();
      expect(asked()).toBe(2);
    });

    it('the end of the 24 hours waits for the end of a start, and a change does not', async () => {
      await restart();
      later(30 * HOUR);
      mocks.period.mockReturnValue(0);
      await read();
      expect(asked()).toBe(1);
      mocks.period.mockReturnValue(1);
      await read();
      expect(asked()).toBe(2);
      mocks.period.mockReturnValue(0);
      ticket = 'now';
      await read();
      expect(asked()).toBe(3);
    });

    it('ends over a restart too when the ticket changed while Overdeck was down', async () => {
      await restart();
      ticket = 'now';
      await read();
      expect(asked()).toBe(2);
    });

    it('stands while no list holds the ticket, and learns its date later', async () => {
      ticket = null;
      await restart();
      await read();
      ticket = 'then';
      await read();
      expect(asked()).toBe(1);
      ticket = null;
      later(25 * HOUR);
      await read(); // asked before the ticket was loaded
      expect(asked()).toBe(2);
      ticket = 'first known';
      await read();
      await restart();
      ticket = 'changed';
      await read();
      expect(asked()).toBe(3);
    });

    it('a branch that appears later ends it only with a commit from after the question', async () => {
      mocks.branch.mockReturnValue(null);
      later(24 * HOUR);
      await read();
      expect(asked()).toBe(2);
      later(HOUR);
      mocks.branch.mockReturnValue({ committedAt: iso(NOW), aheadOfMain: 3 });
      await read();
      expect(asked()).toBe(2);

      mocks.branch.mockReturnValue(null);
      later(24 * HOUR);
      await read();
      expect(asked()).toBe(3);
      later(HOUR);
      mocks.branch.mockReturnValue({ committedAt: iso(NOW + 49 * HOUR + 30 * 60_000), aheadOfMain: 3 });
      await read();
      expect(asked()).toBe(4);
    });

    it('a branch that merges later is shown as merged without a restart and without a question', async () => {
      later(3 * 24 * HOUR);
      lists['o/web'] = [finished(500, Date.now(), { headBranch: 'Feature/PAN-5' }), ...older]; // wall-clock-ok: the faked clock
      expect(await read()).toMatchObject({ number: 500, state: 'MERGED', url: 'https://github.com/o/web/pull/500' });
      lists['o/web'] = older;
      await restart();
      expect(await read()).toMatchObject({ number: 500 });
      expect(asked()).toBe(1);
    });

    it('20 merges of other branches ask nothing', async () => {
      later(2 * HOUR);
      lists['o/web'] = [...Array.from({ length: 20 }, (_, i) => finished(500 + i, Date.now() - i * 60_000)), ...older]; // wall-clock-ok: the faked clock
      await read();
      await restart();
      await read();
      expect(asked()).toBe(1);
    });

    it('a list that does not reach back to it ends it', async () => {
      later(2 * HOUR);
      lists['o/web'] = [...Array.from({ length: 30 }, (_, i) => finished(500 + i, Date.now() - i * 60_000)), ...older]; // wall-clock-ok: the faked clock
      await read();
      expect(asked()).toBe(2);
    });

    it('a merge in a fork or in the second repository of the project neither ends it nor answers for it', async () => {
      lists['o/web'] = [finished(500, NOW, { headBranch: BRANCH, fromFork: true }), finished(501, NOW, { headBranch: BRANCH, state: 'closed' }), ...older];
      lists['o/api'] = [finished(9, NOW, { headBranch: BRANCH })];
      expect(await read()).toBeNull();
      expect(asked()).toBe(1);
    });

    it('each repository of a project has its own', async () => {
      await read('/repos/api');
      expect(asked()).toBe(2);
      lists['o/api'] = [finished(9, NOW, { headBranch: BRANCH })];
      expect(await read('/repos/api')).toMatchObject({ number: 9, url: 'https://github.com/o/api/pull/9' });
      expect(await read()).toBeNull();
      expect(asked()).toBe(2);
    });

    it('a repository that the local state does not hold is asked about once in a process, as before', async () => {
      lists['o/web'] = null;
      later(48 * HOUR);
      await read();
      expect(asked()).toBe(1);
      await restart();
      await read();
      await read();
      expect(asked()).toBe(2);
    });

    it('what an earlier version kept for it is not believed', async () => {
      await flushKeptAnswers(); // the other store writes the same file
      const store = new KeptAnswers<unknown>('pull-requests', { path: join(dir, 'kept.json') });
      store.set('merged:/repos/web\0feature/pan-5', 'merged', { row: null });
      await flushKeptAnswers();
      start();
      await read();
      expect(asked()).toBe(2);
    });

    it('a request without an answer keeps nothing', async () => {
      later(24 * HOUR);
      mocks.runGh.mockRejectedValueOnce(new Error('HTTP 504'));
      expect(await read()).toBeNull();
      await restart();
      await read();
      expect(asked()).toBe(3);
    });
  });

  it('resolves null on a failed read and retries gh on the next call (ac4)', async () => {
    mocks.runGh.mockRejectedValueOnce(new Error('HTTP 504'));
    mocks.runGh.mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 9, url: 'https://github.com/o/r/pull/9', isCrossRepository: false }]) });

    const first = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-3');
    expect(first).toBeNull();

    const second = await readMergedPullRequestForBranch('/repos/overdeck', 'feature/pan-3');
    expect(second).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9', isCrossRepository: false });
    expect(mocks.runGh).toHaveBeenCalledTimes(2);
  });
});
