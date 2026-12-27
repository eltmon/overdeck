/**
 * `readMergedPullRequestForBranch` (PAN-5310): the per-branch merged-PR read
 * for an issue older than the closed listing's ~100-row window reaches. A
 * settled answer — a row or null — is kept for the process lifetime; a
 * failed read is not kept, so the next call tries `gh` again. PAN-7464: a
 * settled answer survives a restart, for 7 days at most.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));

vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({
  runGh: mocks.runGh,
}));

vi.mock('../../../../src/lib/overdeck/pr-cache-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/overdeck/pr-cache-policy.js')>();
  return { ...actual, shouldListPullRequests: async () => true };
});

// The repository a listing names is covered in pr-listing-repo.test.ts (PAN-6813).
vi.mock('../../../../src/lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async () => null }));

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

    it('none is asked for again, because the branch can be merged later (PAN-7646)', async () => {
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
