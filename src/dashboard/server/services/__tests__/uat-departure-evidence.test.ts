/**
 * PAN-5966: positive evidence that a batch member left, for the train-off pass.
 * A readable "not ready" must answer null; only closed, changes requested or a
 * moved head count.
 */
import { describe, expect, it } from 'vitest';
import type { GhPrRow } from '../../../../lib/overdeck/pr-listing.js';
import type { GlabMrRow } from '../../../../lib/overdeck/gitlab-mr-listing.js';
import type { UatGenerationMember } from '../../../../lib/overdeck/merge-types.js';
import { GITHUB_OPEN_LISTING_CAP, memberDepartureEvidence, type DepartureEvidenceDeps, type DepartureRepo } from '../uat-departure-evidence.js';

const HEAD = 'a'.repeat(40);
const MONO: DepartureRepo[] = [{ repoKey: 'overdeck', repoPath: '/repos/overdeck', forge: 'github' }];

const member: UatGenerationMember = { issueId: 'PAN-1', title: 'One', branch: 'feature/pan-1', headSha: HEAD, mergeOrder: 1 };

function deps(github: Record<string, GhPrRow[] | null>, gitlab: Record<string, GlabMrRow[] | null> = {}): DepartureEvidenceDeps {
  return {
    readOpenPullRequests: async (path) => (path in github ? github[path]! : []),
    readMergeRequests: async (path) => (path in gitlab ? gitlab[path]! : []),
  };
}

describe('memberDepartureEvidence', () => {
  it('answers null for an open PR that is merely not ready (mergeable unknown, checks running)', async () => {
    const row: GhPrRow = { headRefName: 'feature/pan-1', headRefOid: HEAD, mergeable: 'UNKNOWN', reviewDecision: 'APPROVED', statusCheckRollup: [{ status: 'IN_PROGRESS' }] };
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': [row] }))).resolves.toBeNull();
  });

  it('accepts an abbreviated head SHA as the same commit', async () => {
    const row: GhPrRow = { headRefName: 'feature/pan-1', headRefOid: HEAD.slice(0, 7) };
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': [row] }))).resolves.toBeNull();
  });

  it('reports a PR that is no longer open', async () => {
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': [] })))
      .resolves.toBe('has no open PR or MR any more (closed or merged)');
  });

  it('reports changes requested', async () => {
    const row: GhPrRow = { headRefName: 'feature/pan-1', headRefOid: HEAD, reviewDecision: 'CHANGES_REQUESTED' };
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': [row] }))).resolves.toBe('had changes requested');
  });

  it('reports a moved head', async () => {
    const row: GhPrRow = { headRefName: 'feature/pan-1', headRefOid: 'b'.repeat(40) };
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': [row] }))).resolves.toBe('branch gained commits');
  });

  it('does not read a PR missing from a full (possibly truncated) GitHub listing as closed', async () => {
    const others: GhPrRow[] = Array.from({ length: GITHUB_OPEN_LISTING_CAP }, (_, i) => ({ headRefName: `feature/pan-${1000 + i}` }));
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': others }))).resolves.toBeNull();
  });

  it('answers null for a member without per-repo rows in a multi-repo project', async () => {
    const two: DepartureRepo[] = [...MONO, { repoKey: 'api', repoPath: '/repos/api', forge: 'gitlab' }];
    await expect(memberDepartureEvidence(member, two, deps({ '/repos/overdeck': [] }))).resolves.toBeNull();
  });

  it('throws when the listing cannot be read, so the reconciler keeps the batch', async () => {
    await expect(memberDepartureEvidence(member, MONO, deps({ '/repos/overdeck': null }))).rejects.toThrow('could not be read');
  });

  describe('polyrepo (MYN shape: GitLab api, GitHub fe)', () => {
    const REPOS: DepartureRepo[] = [
      { repoKey: 'api', repoPath: '/repos/myn/api', forge: 'gitlab' },
      { repoKey: 'fe', repoPath: '/repos/myn/fe', forge: 'github' },
    ];
    const poly: UatGenerationMember = {
      ...member,
      issueId: 'MIN-1142',
      branch: 'feature/min-1142',
      headSha: 'api@aaaaaaa fe@ccccccc',
      repos: [
        { repoKey: 'api', branch: 'feature/min-1142', headSha: HEAD, mergeOrderInRepo: 1 },
        { repoKey: 'fe', branch: 'feature/min-1142', headSha: 'c'.repeat(40), mergeOrderInRepo: 1 },
      ],
    };
    const openMr: GlabMrRow = { source_branch: 'feature/min-1142', state: 'opened', sha: HEAD, detailed_merge_status: 'checking' };
    const openPr: GhPrRow = { headRefName: 'feature/min-1142', headRefOid: 'c'.repeat(40) };

    it('answers null while the MR is open at the batch head, even with GitLab still checking', async () => {
      await expect(memberDepartureEvidence(poly, REPOS, deps({ '/repos/myn/fe': [openPr] }, { '/repos/myn/api': [openMr] })))
        .resolves.toBeNull();
    });

    it('PAN-5995: reports a GitLab MR whose reviewer requested changes', async () => {
      await expect(memberDepartureEvidence(poly, REPOS, deps({ '/repos/myn/fe': [openPr] }, { '/repos/myn/api': [{ ...openMr, detailed_merge_status: 'requested_changes' }] })))
        .resolves.toBe('had changes requested');
    });

    it('reports a head that moved in one member repo', async () => {
      await expect(memberDepartureEvidence(poly, REPOS, deps({ '/repos/myn/fe': [openPr] }, { '/repos/myn/api': [{ ...openMr, sha: 'd'.repeat(40) }] })))
        .resolves.toBe('branch gained commits in api');
    });

    it('reports a member whose MR and PR are all gone (merged or closed)', async () => {
      const merged: GlabMrRow = { ...openMr, state: 'merged' };
      await expect(memberDepartureEvidence(poly, REPOS, deps({ '/repos/myn/fe': [] }, { '/repos/myn/api': [merged] })))
        .resolves.toBe('has no open PR or MR any more (closed or merged)');
    });

    it('never concludes "closed" while a contribution sits in a repo no longer configured, but still sees a moved head', async () => {
      const apiOnly = [REPOS[0]!]; // fe left the configuration (or became read-only)
      await expect(memberDepartureEvidence(poly, apiOnly, deps({}, { '/repos/myn/api': [] }))).resolves.toBeNull();
      await expect(memberDepartureEvidence(poly, apiOnly, deps({}, { '/repos/myn/api': [{ ...openMr, sha: 'd'.repeat(40) }] })))
        .resolves.toBe('branch gained commits in api');
    });

    it('keeps a member that is still open in one repo', async () => {
      await expect(memberDepartureEvidence(poly, REPOS, deps({ '/repos/myn/fe': [] }, { '/repos/myn/api': [openMr] })))
        .resolves.toBeNull();
    });
  });
});
