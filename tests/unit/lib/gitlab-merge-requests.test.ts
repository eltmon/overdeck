import { describe, expect, it, vi } from 'vitest';
import {
  listGitLabMergedMergeRequestHeads,
  type GitLabMergeRequestRow,
  type GitLabRunner,
} from '../../../src/lib/gitlab-merge-requests.js';

describe('gitlab-merge-requests', () => {
  describe('listGitLabMergedMergeRequestHeads', () => {
    it('issues one repo-wide --merged query that answers every head (PAN-3267)', async () => {
      const runner: GitLabRunner = vi.fn(async () => JSON.stringify(
        [{ source_branch: 'feature/min-1', state: 'merged' }] as GitLabMergeRequestRow[],
      ));

      const result = await listGitLabMergedMergeRequestHeads('/test/merged-1', ['feature/min-1', 'feature/min-2'], runner);

      expect(result).toEqual(['feature/min-1']);
      // One subprocess for the repository, NOT one per head — the per-head
      // fan-out is what stalled and broke membership refresh.
      expect(runner).toHaveBeenCalledTimes(1);
      expect(runner).toHaveBeenCalledWith(
        ['mr', 'list', '--merged', '--output', 'json', '--per-page', '100', '--page', '1'],
        '/test/merged-1',
      );
    });

    it("returns exactly the heads present among the repo's merged source branches", async () => {
      const runner: GitLabRunner = vi.fn(async () => JSON.stringify([
        { source_branch: 'feature/min-1', state: 'merged' },
        { source_branch: 'feature/min-3', state: 'merged' },
        { source_branch: 'feature/someone-elses-branch', state: 'merged' },
      ] as GitLabMergeRequestRow[]));

      const result = await listGitLabMergedMergeRequestHeads(
        '/test/merged-2',
        ['feature/min-1', 'feature/min-2', 'feature/min-3'],
        runner,
      );

      expect(result).toEqual(['feature/min-1', 'feature/min-3']);
    });

    it('requests page N+1 when a merged-MR page contains exactly 100 rows', async () => {
      const runner: GitLabRunner = vi.fn(async (args) => {
        if (args.at(-1) === '1') {
          return JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
            source_branch: 'feature/min-multipage',
            iid: i,
          } as GitLabMergeRequestRow)));
        }
        if (args.at(-1) === '2') {
          return JSON.stringify([{
            source_branch: 'feature/min-multipage',
            iid: 100,
          } as GitLabMergeRequestRow]);
        }
        throw new Error(`Unexpected page: ${args.at(-1)}`);
      });

      const result = await listGitLabMergedMergeRequestHeads(
        '/test/merged-3',
        ['feature/min-multipage'],
        runner,
      );

      expect(result).toEqual(['feature/min-multipage']);
      expect(runner).toHaveBeenCalledTimes(2);
      expect(runner).toHaveBeenNthCalledWith(
        2,
        ['mr', 'list', '--merged', '--output', 'json', '--per-page', '100', '--page', '2'],
        '/test/merged-3',
      );
    });

    it('returns empty array when no heads are provided', async () => {
      const runner: GitLabRunner = vi.fn();

      const result = await listGitLabMergedMergeRequestHeads('/test/merged-5', [], runner);

      expect(result).toEqual([]);
      expect(runner).not.toHaveBeenCalled();
    });

    it('given a rejecting runner, rejects with the error (not silently treating as unmerged)', async () => {
      const runner: GitLabRunner = vi.fn(async () => {
        throw new Error('glab error');
      });

      await expect(
        listGitLabMergedMergeRequestHeads('/test/merged-6', ['feature/min-1'], runner),
      ).rejects.toThrow('glab error');
    });

    it('given malformed JSON, rejects with parse error', async () => {
      const runner: GitLabRunner = vi.fn(async () => 'not json');

      await expect(
        listGitLabMergedMergeRequestHeads('/test/merged-7', ['feature/test'], runner),
      ).rejects.toThrow();
    });

    it('caches by repoPath for 30s, dedupes concurrent calls, and serves other heads from the same snapshot', async () => {
      vi.useFakeTimers();
      try {
        vi.resetModules();
        const { listGitLabMergedMergeRequestHeads: listMergedWithFreshCache } =
          await import('../../../src/lib/gitlab-merge-requests.js');
        const runner: GitLabRunner = vi.fn(async () => JSON.stringify([
          { source_branch: 'feature/min-1' },
          { source_branch: 'feature/min-2' },
        ] as GitLabMergeRequestRow[]));

        const first = listMergedWithFreshCache('/test/merged-8', ['feature/min-1'], runner);
        const concurrent = listMergedWithFreshCache('/test/merged-8', ['feature/min-1'], runner);
        expect(runner).toHaveBeenCalledTimes(1);
        const [result1, result2] = await Promise.all([first, concurrent]);
        expect(result1).toEqual(['feature/min-1']);
        expect(result2).toEqual(result1);

        const cached = await listMergedWithFreshCache('/test/merged-8', ['feature/min-1'], runner);
        expect(runner).toHaveBeenCalledTimes(1);
        expect(cached).toEqual(result1);

        // PAN-3267: a DIFFERENT head hits the same repo snapshot — under the old
        // per-head cache key this was a fresh subprocess every time.
        const otherHead = await listMergedWithFreshCache('/test/merged-8', ['feature/min-2'], runner);
        expect(runner).toHaveBeenCalledTimes(1);
        expect(otherHead).toEqual(['feature/min-2']);

        await vi.advanceTimersByTimeAsync(31_000);
        const reloaded = await listMergedWithFreshCache('/test/merged-8', ['feature/min-1'], runner);
        expect(runner).toHaveBeenCalledTimes(2);
        expect(reloaded).toEqual(result1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
