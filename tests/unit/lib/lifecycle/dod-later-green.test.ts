import { describe, expect, it, vi } from 'vitest';

import type { CommitCheckRuns } from '../../../../src/lib/overdeck/pull-requests.js';
import type { LifecycleContext } from '../../../../src/lib/lifecycle/types.js';
import { findLaterGreenDefaultBranchRun, type MainVerifyRule } from '../../../../src/lib/lifecycle/dod-later-green.js';

const runs = (successful: string[], failed: string[] = [], pending: string[] = []): CommitCheckRuns => ({
  total: successful.length + failed.length + pending.length,
  names: [...successful, ...failed, ...pending],
  successful,
  failed,
  pending,
});

const ctx = {} as LifecycleContext;
const mergeCommit = 'merge123';

describe('findLaterGreenDefaultBranchRun (PAN-5663: MainVerifyRule)', () => {
  it('all mode: skips a candidate carrying only a bookkeeping check and accepts the next green candidate', async () => {
    const checksBySha: Record<string, CommitCheckRuns> = {
      bk: runs(['reject-planning-paths']),
      green: runs(['test']),
    };
    const readCheckRuns = vi.fn(async (_ctx: LifecycleContext, sha: string) => checksBySha[sha]!);
    const rule: MainVerifyRule = { mode: 'all', ranOnMerge: ['test'] };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns,
      readContainingDefaultBranchCommits: async () => ['bk', 'green'],
    });

    expect(result.run?.sha).toBe('green');
    // bk never carried the rule's required name, so it was skipped for free, not probed.
    expect(readCheckRuns).toHaveBeenCalledTimes(2);
  });

  it('all mode: accepts a carrying candidate where a ran-on-merge check is now skipped', async () => {
    const checks: CommitCheckRuns = {
      total: 2,
      names: ['test', 'Mintlify Deployment'],
      successful: ['test'],
      failed: [],
      pending: [],
    };
    const rule: MainVerifyRule = { mode: 'all', ranOnMerge: ['test', 'Mintlify Deployment'] };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => checks,
      readContainingDefaultBranchCommits: async () => ['later'],
    });

    expect(result.run?.sha).toBe('later');
  });

  it('all mode: a carrying candidate with a failed run is not accepted', async () => {
    const rule: MainVerifyRule = { mode: 'all', ranOnMerge: ['test'] };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => runs([], ['test']),
      readContainingDefaultBranchCommits: async () => ['red'],
    });

    expect(result.run).toBeNull();
  });

  it('all mode, ranOnMerge: []: a zero-run candidate is skipped for free and a carrying one is accepted', async () => {
    const checksBySha: Record<string, CommitCheckRuns> = {
      empty: runs([]),
      tip: runs(['test']),
    };
    const readCheckRuns = vi.fn(async (_ctx: LifecycleContext, sha: string) => checksBySha[sha]!);
    const rule: MainVerifyRule = { mode: 'all', ranOnMerge: [] };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns,
      readContainingDefaultBranchCommits: async () => ['empty', 'tip'],
    });

    expect(result.run?.sha).toBe('tip');
  });

  it('named mode reproduces the existing bookkeeping-skip behavior', async () => {
    const required = ['test', 'lint', 'build (22)', 'reject-planning-paths'];
    const checksBySha: Record<string, CommitCheckRuns> = {
      bk: runs(['reject-planning-paths']),
      green: runs(required),
    };
    const readCheckRuns = vi.fn(async (_ctx: LifecycleContext, sha: string) => checksBySha[sha]!);
    const rule: MainVerifyRule = { mode: 'named', required };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns,
      readContainingDefaultBranchCommits: async () => ['bk', 'green'],
    });

    expect(result.run?.sha).toBe('green');
    expect(readCheckRuns).toHaveBeenCalledTimes(2);
  });
});
