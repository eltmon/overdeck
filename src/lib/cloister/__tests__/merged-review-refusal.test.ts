/**
 * PAN-5868: what a review request for a merged issue is told. The lookup only
 * changes the refusal's text; nothing it finds makes a merged issue reviewable.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ProjectPrListingDeps, ProjectPrRow } from '../../overdeck/project-pr-listing.js';
import { refuseMergedReview, type MergedReviewRefusalDeps } from '../merged-review-refusal.js';

const REPO = { repoKey: 'overdeck', repoPath: '/repo', forge: 'github' as const, branchPrefix: 'feature/' };

function row(branch: string | undefined, number: number): ProjectPrRow {
  return {
    repo: REPO, branch, draft: false,
    pr: { number, url: `https://github.com/eltmon/overdeck/pull/${number}`, reviewState: 'none', checks: 'green', mergeable: true, merged: false },
  };
}

function deps(rows: ProjectPrRow[], overrides: MergedReviewRefusalDeps = {}): MergedReviewRefusalDeps {
  return {
    mergedGuard: async () => ({ skip: true, reason: 'GitHub PR #5816 is merged' }),
    resolveProject: () => ({ projectPath: '/repo' }),
    listOpen: async () => rows,
    ...overrides,
  };
}

const REOPEN = { kind: 'already-merged', message: 'PAN-5698 is already merged. Reopen the issue first.' };

describe('refuseMergedReview (PAN-5868)', () => {
  it('does not refuse when the issue branch itself carries an open follow-up PR', async () => {
    const listOpen = vi.fn(async () => []);
    const refusal = await refuseMergedReview('PAN-5698', deps([], {
      mergedGuard: async () => ({ skip: false, reason: 'follow-up open', followUpPr: 5820 }), listOpen,
    }));

    expect(refusal).toBeNull();
    expect(listOpen).not.toHaveBeenCalled();
  });

  it('does not refuse while reviews read a recorded follow-up branch that is not merged (PAN-7222)', async () => {
    const mergedGuard = async () => ({ skip: false, reason: 'open and not merged' });
    expect(await refuseMergedReview('PAN-5698', deps([row('feature/pan-5698-followup', 5820)], { mergedGuard, reviewBranch: () => 'feature/pan-5698-followup' }))).toBeNull();
    expect(await refuseMergedReview('PAN-5698', deps([], { mergedGuard, reviewBranch: () => 'feature/pan-5698' }))).toEqual(REOPEN);
  });

  it('names the open PR on another branch and the steps that get it reviewed', async () => {
    const refusal = await refuseMergedReview('pan-5698', deps([row('feature/pan-5698-followup', 5820)]));

    expect(refusal?.kind).toBe('already-merged');
    const message = (refusal as { message: string }).message;
    for (const part of [
      'PR #5820 (https://github.com/eltmon/overdeck/pull/5820)',
      'feature/pan-5698-followup',
      'pan review request PAN-5698 --workspace <the worktree on that branch>',
    ]) expect(message).toContain(part);
    expect(message).not.toContain('Reopen the issue');
  });

  it.each([
    'feature/pan-5698-followup', 'feature/PAN-5698_2', 'fix/pan-5698', 'pan-5698-tests', 'strike/pan-5698',
  ])('reads %s as a branch of PAN-5698', async (branch) => {
    const refusal = await refuseMergedReview('PAN-5698', deps([row(branch, 5820)]));
    expect(refusal).toEqual({ kind: 'already-merged', message: expect.stringContaining(branch) });
  });

  it.each([
    'feature/pan-56981', 'feature/pan-569', 'feature/japan-5698', 'feature/min-5698', 'feature/unrelated', undefined,
    // The issue's own branch is the merged guard's question, not this one's.
    'feature/pan-5698',
  ])('keeps the reopen advice when the only open PR is on %s', async (branch) => {
    expect(await refuseMergedReview('PAN-5698', deps([row(branch, 5820)]))).toEqual(REOPEN);
  });

  it('points a polyrepo GitLab follow-up at the member repo, its branch prefix and its MR', async () => {
    const member = { ...row('fix/min-1201-followup', 44), repo: { repoKey: 'api', repoPath: '/myn/api', forge: 'gitlab' as const, branchPrefix: 'work/' } };
    const refusal = await refuseMergedReview('MIN-1201', deps([member, { ...member, branch: 'work/min-1201' }], {
      resolveProject: () => ({ projectPath: '/myn' }),
    }));

    const message = (refusal as { message: string }).message;
    for (const part of ['MR !44', 'workspaces/feature-min-1201/api', 'git push origin work/min-1201`', 'close MR !44']) expect(message).toContain(part);
    expect(message).not.toContain('feature/min-1201');
  });

  it('never puts an unusual branch name into a command', async () => {
    const refusal = await refuseMergedReview('PAN-5698', deps([row('feature/pan-5698-$(id)', 5820)]));

    const message = (refusal as { message: string }).message;
    expect(message).toContain('#5820');
    expect(message).not.toContain('git merge origin/');
  });

  it('names the newest PR when several are open', async () => {
    const refusal = await refuseMergedReview('PAN-5698', deps([row('feature/pan-5698-a', 5820), row('feature/pan-5698-b', 5830)]));
    expect(refusal).toEqual({ kind: 'already-merged', message: expect.stringContaining('#5830') });
  });

  it('refuses with the reason when the merged guard could not read the issue branch', async () => {
    const refusal = await refuseMergedReview('PAN-5698', deps([], {
      mergedGuard: async () => ({ skip: false, reason: 'Unable to verify merge state: rate limited', unreadable: true }),
    }));
    expect(refusal).toEqual({ kind: 'follow-up-unreadable', error: expect.stringContaining('rate limited') });
  });

  it.each([
    ['GitHub', (listing: ProjectPrListingDeps) => listing.readOpenPullRequests!('/repo/api')],
    ['GitLab', (listing: ProjectPrListingDeps) => listing.readMergeRequests!('/repo/api')],
  ])('refuses with the reason when a %s listing answers null, never as "no follow-up"', async (_forge, readMember) => {
    const refusal = await refuseMergedReview('PAN-5698', deps([], {
      readOpenPullRequests: async () => null,
      readMergeRequests: async () => null,
      listOpen: async (_projectPath, listing) => { await readMember(listing); return []; },
    }));
    expect(refusal).toEqual({ kind: 'follow-up-unreadable', error: expect.stringContaining('/repo/api') });
  });
});
