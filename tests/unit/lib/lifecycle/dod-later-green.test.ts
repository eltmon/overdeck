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

describe('findLaterGreenDefaultBranchRun: main-push provenance (PAN-6591)', () => {
  const required = ['test'];
  const rule: MainVerifyRule = { mode: 'named', required };

  it('skips a green candidate without main-push provenance and accepts the next proven one', async () => {
    const confirmMainProvenance = vi.fn(async (_ctx: LifecycleContext, _mergeCommit: string, sha: string) => sha === 'main');

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => runs(required),
      readContainingDefaultBranchCommits: async () => ['side', 'main'],
      confirmMainProvenance,
    });

    expect(result.run?.sha).toBe('main');
  });

  it('misses with a provenance note when the only green candidate has no main-push provenance', async () => {
    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => runs(required),
      readContainingDefaultBranchCommits: async () => ['side'],
      confirmMainProvenance: async () => false,
    });

    expect(result.run).toBeNull();
    expect(result.note).toContain('1 green candidate(s) skipped: not CI-tested as a push to main');
  });

  it('maps a provenance error to the later-run-evidence-unavailable note', async () => {
    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => runs(required),
      readContainingDefaultBranchCommits: async () => ['side'],
      confirmMainProvenance: async () => { throw new Error('gh down'); },
    });

    expect(result.run).toBeNull();
    expect(result.note).toBe('later-run evidence unavailable: gh down');
  });

  it('without confirmMainProvenance in deps, accepts the first green candidate as before', async () => {
    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async () => runs(required),
      readContainingDefaultBranchCommits: async () => ['first'],
    });

    expect(result.run?.sha).toBe('first');
  });

  it('never calls confirmMainProvenance for a candidate that is not green', async () => {
    const confirmMainProvenance = vi.fn(async () => true);
    const checksBySha: Record<string, CommitCheckRuns> = {
      red: runs([], required),
      green: runs(required),
    };

    const result = await findLaterGreenDefaultBranchRun(ctx, mergeCommit, rule, {
      readCheckRuns: async (_ctx, sha) => checksBySha[sha]!,
      readContainingDefaultBranchCommits: async () => ['red', 'green'],
      confirmMainProvenance,
    });

    expect(result.run?.sha).toBe('green');
    expect(confirmMainProvenance).toHaveBeenCalledTimes(1);
    expect(confirmMainProvenance).toHaveBeenCalledWith(ctx, mergeCommit, 'green');
  });
});
