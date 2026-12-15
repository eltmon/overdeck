/**
 * PAN-4384: the merge-ready-but-conflicting predicate and the head-bound
 * approval read, judged from injected forge facts and GitHub reviews.
 */
import { describe, expect, it, vi } from 'vitest';

import { evaluateConflictRepairGate, readApprovalStandsAtHead } from '../merge-gate.js';
import { emptyPrFacts, readGitLabMrFacts, type GitHubReviewsAtHead, type PrFacts } from '../pr-facts.js';

const HEAD = 'dddd444400000000000000000000000000000000';
const OLD = 'aaaa111100000000000000000000000000000000';

function conflictingFacts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts('PAN-1'),
    forge: 'github',
    url: 'https://github.com/eltmon/overdeck/pull/4317',
    number: 4317,
    exists: true,
    open: true,
    headSha: HEAD,
    headBranch: 'feature/pan-1',
    reviewDecision: 'APPROVED',
    approved: true,
    approvedAtHead: true,
    mergeable: false,
    mergeableState: 'dirty',
    checks: 'green',
    testChecks: 'green',
    testJobSucceeded: true,
    ...overrides,
  };
}

function reviewOf(commit: string): GitHubReviewsAtHead {
  return {
    headRefOid: HEAD,
    reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: commit } }],
  };
}

function gateDeps(facts: PrFacts, reviews: GitHubReviewsAtHead = reviewOf(OLD)) {
  const readReviews = vi.fn(async () => reviews);
  return {
    readReviews,
    deps: {
      getFacts: async () => facts,
      readReviews,
      overdeckLogins: async () => ['overdeck-agent[bot]'],
      ciTestsRequired: () => true,
      uatRequired: async () => true,
    },
  };
}

describe('evaluateConflictRepairGate', () => {
  it('is conflicting for an open PR approved at its head, green, and not mergeable', async () => {
    const { deps, readReviews } = gateDeps(conflictingFacts());
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
    expect(result.facts.headSha).toBe(HEAD);
    expect(result.staleApproval).toBeUndefined();
    expect(readReviews).not.toHaveBeenCalled();
  });

  it('proves approval at head from a GitHub review read directly when no marker names the head', async () => {
    const { deps, readReviews } = gateDeps(conflictingFacts({ approvedAtHead: undefined }), reviewOf(HEAD));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
    expect(readReviews).toHaveBeenCalledWith('eltmon/overdeck', 4317);
  });

  it('is not conflicting when the forge says mergeable', async () => {
    const { deps } = gateDeps(conflictingFacts({ mergeable: true }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(false);
  });

  it('is not conflicting while the forge has not computed mergeability', async () => {
    const { deps } = gateDeps(conflictingFacts({ mergeable: null }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(false);
  });

  it.each(['pending', 'none'] as const)('is conflicting when checks are %s (no CI on a conflicting PR)', async (checks) => {
    const { deps } = gateDeps(conflictingFacts({ checks }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(true);
  });

  it('is not conflicting when checks are red', async () => {
    const { deps } = gateDeps(conflictingFacts({ checks: 'red' }));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(false);
    expect(result.reason).toContain('CI checks failing on PR HEAD');
    expect(result.reason).toBe(`CI checks failing on PR HEAD ${HEAD}`);
  });

  it('is conflicting when every failing check was cancelled or timed out (PAN-4917)', async () => {
    const { deps } = gateDeps(conflictingFacts({
      checks: 'red',
      checkFailures: [
        { name: 'Prompt change trailer gate', conclusion: 'CANCELLED' },
        { name: 'build (22)', conclusion: 'TIMED_OUT' },
      ],
    }));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
  });

  it('is not conflicting when a cancelled check sits beside a failed one, and names both (PAN-4917)', async () => {
    const { deps } = gateDeps(conflictingFacts({
      checks: 'red',
      checkFailures: [
        { name: 'Prompt change trailer gate', conclusion: 'CANCELLED' },
        { name: 'test', conclusion: 'FAILURE' },
      ],
    }));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(false);
    expect(result.reason).toBe(`CI checks failing on PR HEAD ${HEAD}: Prompt change trailer gate (CANCELLED), test (FAILURE)`);
  });

  it('names a failing commit status in the decline reason (PAN-4917)', async () => {
    const { deps } = gateDeps(conflictingFacts({
      checks: 'red',
      checkFailures: [{ name: 'dagger/test', conclusion: 'ERROR' }],
    }));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(false);
    expect(result.reason).toMatch(/: dagger\/test \(ERROR\)$/);
  });

  it('is not conflicting for a draft', async () => {
    const { deps } = gateDeps(conflictingFacts({ draft: true }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(false);
  });

  it('is not conflicting when changes are requested', async () => {
    const { deps } = gateDeps(conflictingFacts({ changesRequested: true }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(false);
  });

  it('is conflicting with a stale approval when the only approving review names an older commit', async () => {
    const { deps, readReviews } = gateDeps(conflictingFacts({ approvedAtHead: undefined }), reviewOf(OLD));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
    expect(result.staleApproval).toBe(true);
    expect(readReviews).toHaveBeenCalled();
  });

  it('is not conflicting when the forge reports no approval at any head', async () => {
    const { deps } = gateDeps(
      conflictingFacts({ reviewDecision: 'REVIEW_REQUIRED', approved: false, approvedAtHead: undefined }),
      reviewOf(OLD),
    );
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(false);
    expect(result.reason).toContain('not approved at PR HEAD');
  });

  it('never marks a GitLab MR stale', async () => {
    const { deps } = gateDeps(conflictingFacts({ forge: 'gitlab', approvedAtHead: undefined }));
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
    expect(result.staleApproval).toBeUndefined();
  });

  it('matches PR #4440 after its head moved past the approval', async () => {
    const { deps } = gateDeps(
      conflictingFacts({ approvedAtHead: undefined, testChecks: 'none', testJobSucceeded: false }),
      reviewOf(OLD),
    );
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result.conflicting).toBe(true);
    expect(result.staleApproval).toBe(true);
  });

  it('waives the CI test job on a conflicting head', async () => {
    const { deps } = gateDeps(conflictingFacts({ testChecks: 'none', testJobSucceeded: false }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(true);
  });

  it('matches PR #4440', async () => {
    const { deps } = gateDeps(conflictingFacts({
      checks: 'green',
      testChecks: 'none',
      testJobSucceeded: false,
      mergeable: false,
      approvedAtHead: true,
    }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(true);
  });

  it('holds a failed UAT at the head when UAT is required', async () => {
    const { deps } = gateDeps(conflictingFacts({ uatVerdict: { status: 'failed', sha: HEAD, postedAt: null } }));
    expect((await evaluateConflictRepairGate('PAN-1', deps)).conflicting).toBe(false);
  });

  it('is not conflicting when the forge read failed', async () => {
    const { deps } = gateDeps({ ...emptyPrFacts('PAN-1', 'gh failed'), mergeable: false });
    const result = await evaluateConflictRepairGate('PAN-1', deps);
    expect(result).toEqual(expect.objectContaining({ conflicting: false, reason: 'gh failed' }));
  });
});

describe('PAN-5825: GitLab merge status', () => {
  const MR_URL = 'https://gitlab.com/g/infra/-/merge_requests/30';
  const row = { iid: 30, web_url: MR_URL, state: 'opened', source_branch: 'feature/min-1', sha: HEAD };

  async function gateResultFor(status: string) {
    const view = {
      iid: 30, state: 'opened', web_url: MR_URL, sha: HEAD, source_branch: 'feature/min-1',
      head_pipeline: { status: 'success' }, detailed_merge_status: status,
    };
    const facts = await readGitLabMrFacts('MIN-1', row as never, {
      viewGitLabMr: async () => view as never,
      readGitLabApprovals: async () => ({
        approved: true, approvals_required: 0, approvals_left: 0,
        approved_by: [{ user: { username: 'eltmon' } }],
      }),
    });
    return evaluateConflictRepairGate('MIN-1', { getFacts: async () => facts, uatRequired: async () => false });
  }

  it.each(['unchecked', 'checking', 'preparing', 'approvals_syncing', 'ci_must_pass', 'ci_still_running', 'discussions_not_resolved'])(
    '%s is not conflicting',
    async (status) => {
      const result = await gateResultFor(status);
      expect(result.conflicting).toBe(false);
      expect(result.reason).toBe('PR is not conflicting');
    },
  );

  it('conflict is conflicting', async () => {
    const result = await gateResultFor('conflict');
    expect(result.conflicting).toBe(true);
  });
});

describe('readApprovalStandsAtHead', () => {
  const noWorkspaceEvidence = async () => null;

  it('is true for a verdict marker at the head', async () => {
    const { deps, readReviews } = gateDeps(conflictingFacts({ mergeable: true }));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(true);
    expect(readReviews).toHaveBeenCalledTimes(1);
  });

  it('is true for a GitHub review of the head', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true }), reviewOf(HEAD));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(true);
  });

  it('is false when the approving review names an older commit', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true }), reviewOf(OLD));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(false);
  });

  it('reads the facts by branch so neither cache answers with a pre-push head', async () => {
    const { deps } = gateDeps(conflictingFacts({ mergeable: true }), reviewOf(HEAD));
    const getFacts = vi.fn(deps.getFacts);
    await readApprovalStandsAtHead('PAN-1', { ...deps, getFacts, findWorkBeyondPrHead: noWorkspaceEvidence });
    expect(getFacts).toHaveBeenCalledWith('PAN-1', { preferBranch: 'feature/pan-1' });
  });

  it('is undefined when the facts carry an error', async () => {
    const { deps } = gateDeps(emptyPrFacts('PAN-1', 'gh failed'));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBeUndefined();
  });

  it('is undefined for a GitLab MR without a marker', async () => {
    const { deps } = gateDeps(conflictingFacts({ forge: 'gitlab', approvedAtHead: undefined }));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBeUndefined();
  });

  it('is false for a marker at the forge head when a newer commit was pushed (PAN-6527)', async () => {
    const { deps, readReviews } = gateDeps(conflictingFacts({ mergeable: true }));
    const findWorkBeyondPrHead = vi.fn(async () => ({ kind: 'pushed' as const, branch: 'feature/pan-1', tip: 'ffff' }));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead })).toBe(false);
    expect(readReviews).not.toHaveBeenCalled();
  });

  it('is false for a review of the forge head when a newer commit was pushed (PAN-6527)', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true }), reviewOf(HEAD));
    const findWorkBeyondPrHead = async () => ({ kind: 'pushed' as const, branch: 'feature/pan-1', tip: 'ffff' });
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead })).toBe(false);
  });

  it('passes includeUnpushed to the workspace check', async () => {
    const facts = conflictingFacts({ mergeable: true });
    const { deps } = gateDeps(facts);
    const findWorkBeyondPrHead = vi.fn(async () => null);
    await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead }, { includeUnpushed: true });
    expect(findWorkBeyondPrHead).toHaveBeenCalledWith('PAN-1', expect.objectContaining({ headSha: facts.headSha, headBranch: facts.headBranch }), { includeUnpushed: true });
  });

  it('is false when the head moved between the two forge reads (PAN-6527)', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true, headSha: OLD }), reviewOf(OLD));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(false);
  });

  it('is false for a marker at the first-read head when the second read reports another head (PAN-6527)', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: true, mergeable: true, headSha: OLD }), reviewOf(OLD));
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(false);
  });

  it('is true for a marker at the head when the reviews cannot be read', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: true, mergeable: true }));
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => { throw new Error('gh failed'); });
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, readReviews, findWorkBeyondPrHead: noWorkspaceEvidence })).toBe(true);
  });

  it('is undefined when the reviews cannot be read', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true }));
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => { throw new Error('gh failed'); });
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, readReviews, findWorkBeyondPrHead: noWorkspaceEvidence })).toBeUndefined();
  });

  it('is undefined when the reviews read reports no head', async () => {
    const { deps } = gateDeps(conflictingFacts({ approvedAtHead: undefined, mergeable: true }), { headRefOid: null, reviews: [] });
    expect(await readApprovalStandsAtHead('PAN-1', { ...deps, findWorkBeyondPrHead: noWorkspaceEvidence })).toBeUndefined();
  });
});
