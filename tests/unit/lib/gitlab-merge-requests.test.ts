import { afterEach, describe, expect, it, vi } from 'vitest';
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
        const listRecent = vi.fn(async () => [{ source_branch: 'feature/min-2' }]);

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
        const reloaded = await listMergedWithFreshCache('/test/merged-8', ['feature/min-1'], runner, listRecent);
        // PAN-6908: a later load reads the shared merged page, not every page again.
        expect(runner).toHaveBeenCalledTimes(1);
        expect(listRecent).toHaveBeenCalledTimes(1);
        expect(reloaded).toEqual(result1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('later loads of the merged heads (PAN-6908)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const KNOWN = { iid: 1, source_branch: 'feature/min-1' };
    const HEADS = ['feature/min-1', 'feature/min-9'];

    /** A repo whose first full read is done and whose 30-second cache has ended. */
    async function afterFirstRead(repo: string) {
      vi.useFakeTimers();
      let rows: object[] = [KNOWN];
      const runner = vi.fn<GitLabRunner>(async () => JSON.stringify(rows));
      expect(await listGitLabMergedMergeRequestHeads(repo, HEADS, runner)).toEqual(['feature/min-1']);
      await vi.advanceTimersByTimeAsync(31_000);
      return { runner, setRows: (next: object[]) => { rows = next; } };
    }

    it('finds a newly merged branch on the shared page without reading every page', async () => {
      const { runner } = await afterFirstRead('/test/later-1');

      const result = await listGitLabMergedMergeRequestHeads('/test/later-1', HEADS, runner, async () => [{ iid: 9, source_branch: 'feature/min-9' }]);

      expect(result).toEqual(HEADS);
      expect(runner).toHaveBeenCalledTimes(1);
    });

    it('reads every page again only when a full page holds no known MR', async () => {
      const { runner, setRows } = await afterFirstRead('/test/later-2');
      const unknown = Array.from({ length: 100 }, (_, i) => ({ iid: 1_000 + i, source_branch: `feature/min-${1_000 + i}` }));

      await listGitLabMergedMergeRequestHeads('/test/later-2', HEADS, runner, async () => [...unknown.slice(1), KNOWN]);
      expect(runner).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(31_000);
      setRows([KNOWN, { iid: 9, source_branch: 'feature/min-9' }]);
      const newer = unknown.map((row) => ({ ...row, iid: row.iid + 1_000 }));
      expect(await listGitLabMergedMergeRequestHeads('/test/later-2', HEADS, runner, async () => newer)).toEqual(HEADS);
      expect(runner).toHaveBeenCalledTimes(2);
    });

    it('rejects when the shared page cannot be read', async () => {
      const { runner } = await afterFirstRead('/test/later-3');

      await expect(listGitLabMergedMergeRequestHeads('/test/later-3', HEADS, runner, async () => { throw new Error('GitLab API 502'); }))
        .rejects.toThrow('GitLab API 502');
    });
  });
});
