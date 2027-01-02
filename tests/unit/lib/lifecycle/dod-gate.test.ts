import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const issueClosureMocks = vi.hoisted(() => ({
  isIssueClosed: vi.fn(),
  isTrackerIssueClosed: vi.fn(),
}));

vi.mock('../../../../src/lib/cloister/issue-closed.js', () => ({
  isIssueClosed: issueClosureMocks.isIssueClosed,
  isTrackerIssueClosed: issueClosureMocks.isTrackerIssueClosed,
}));

import type { VerificationArtifact } from '../../../../src/lib/cloister/verification-artifact.js';
import type { CommitCheckRuns, IssuePullRequestData } from '../../../../src/lib/overdeck/pull-requests.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';
import { resolveMainVerifyChecks } from '../../../../src/lib/lifecycle/dod-main-verify-checks.js';
import { PullRequestReadError } from '../../../../src/lib/lifecycle/dod-pr-read.js';
import {
  checkMergedRow,
  checkMainVerifyRow,
  checkDeployRow,
  checkPostMergeRow,
  checkReviewRow,
  checkTestsRow,
  checkVerificationRow,
  evaluateDodGate,
  readContainingDefaultBranchCommits,
  type DodStatusRowDeps,
} from '../../../../src/lib/lifecycle/dod-gate.js';
import { confirmMainPushProvenance, defaultMainProvenanceDeps } from '../../../../src/lib/lifecycle/dod-main-provenance.js';
import { BRANCH_ABSENT_MERGE_ERROR, DOD_ROWS, type DodRowId, type DodRowResult } from '../../../../src/lib/lifecycle/dod.js';
import { stepFailed, stepOk, stepSkipped } from '../../../../src/lib/lifecycle/types.js';

const issueId = 'PAN-2715';

/**
 * PAN-3917: rows 1-3 read the PR and the workspace's verification artifact —
 * the two owners of those facts. There is no status row or journal left.
 */
function pr(overrides: Partial<IssuePullRequestData> = {}): IssuePullRequestData {
  return {
    number: 42,
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }],
    ...overrides,
  } as IssuePullRequestData;
}

function artifact(overrides: Partial<VerificationArtifact> = {}): VerificationArtifact {
  return {
    issueId,
    ranAt: '2026-07-15T00:00:00Z',
    outcome: 'passed',
    gates: [],
    ...overrides,
  };
}

function deps(
  pullRequest: IssuePullRequestData | null,
  verification: VerificationArtifact | null = null,
): DodStatusRowDeps {
  return { readPullRequest: () => pullRequest, readVerification: () => verification };
}

describe('Definition-of-Done status rows', () => {
  it('passes an approved PR with green checks and a passed verification artifact', async () => {
    const source = deps(pr(), artifact());
    expect(await checkReviewRow(issueId, source)).toMatchObject({ status: 'pass', observed: 'PR #42 reviewDecision: APPROVED' });
    expect(await checkTestsRow(issueId, source)).toMatchObject({ status: 'pass', observed: 'PR #42 checks: all 1 check(s) green' });
    expect(await checkVerificationRow(issueId, source)).toMatchObject({
      status: 'pass',
      observed: 'verification artifact: passed at 2026-07-15T00:00:00Z',
    });
  });

  it('reports the actual non-passing forge verdict', async () => {
    const source = deps(
      pr({ reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] } as Partial<IssuePullRequestData>),
      artifact({ outcome: 'failed', failedCheck: 'lint' }),
    );
    expect(await checkReviewRow(issueId, source)).toMatchObject({ status: 'miss', observed: 'PR #42 reviewDecision: CHANGES_REQUESTED' });
    expect(await checkTestsRow(issueId, source)).toMatchObject({ status: 'miss', observed: 'PR #42 checks: 1 of 1 check(s) not green: test failure' });
    expect(await checkVerificationRow(issueId, source)).toMatchObject({ status: 'miss' });
  });

  it('misses on a pending review and on checks still running', async () => {
    const source = deps(pr({
      reviewDecision: null,
      statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }],
    } as Partial<IssuePullRequestData>));
    expect(await checkReviewRow(issueId, source)).toMatchObject({ status: 'miss', observed: 'PR #42 reviewDecision: none' });
    expect(await checkTestsRow(issueId, source)).toMatchObject({ status: 'miss', observed: 'PR #42 checks: 1 of 1 check(s) not finished: test still running' });
  });

  it('accepts a missing verification artifact when merged work is green on main', async () => {
    // An out-of-band landing bypasses merge-ops, which normally runs the gate.
    const row = await checkVerificationRow(
      issueId,
      deps(pr(), null),
      { trackerClosed: false, landedWork: true, mainVerifyStatus: 'pass' },
    );

    expect(row).toMatchObject({
      status: 'pass',
      observed: 'no verification artifact in the workspace; verification satisfied by green main CI after landing',
    });
  });

  // PAN-4543: a duplicate run that found the PR merged after its gates left
  // 'running' on disk. Landed work with green main CI settles that stale file.
  it('accepts a stale running verification artifact when merged work is green on main', async () => {
    const row = await checkVerificationRow(
      issueId,
      deps(pr(), artifact({ outcome: 'running', ranAt: '2026-10-04T05:44:24Z' })),
      { trackerClosed: false, landedWork: true, mainVerifyStatus: 'pass' },
    );

    expect(row).toMatchObject({
      status: 'pass',
      observed: 'verification artifact: running at 2026-10-04T05:44:24Z; stale non-terminal artifact — verification satisfied by green main CI after landing',
    });
  });

  it('keeps a running verification artifact blocking until main CI is green', async () => {
    const running = deps(pr(), artifact({ outcome: 'running', ranAt: '2026-10-04T05:44:24Z' }));

    expect(await checkVerificationRow(issueId, running, {
      trackerClosed: false, landedWork: true, mainVerifyStatus: 'miss',
    })).toMatchObject({ status: 'miss' });
  });

  it('keeps a running verification artifact blocking when the work has not landed', async () => {
    const running = deps(pr(), artifact({ outcome: 'running', ranAt: '2026-10-04T05:44:24Z' }));

    expect(await checkVerificationRow(issueId, running, {
      trackerClosed: false, landedWork: false, mainVerifyStatus: 'pass',
    })).toMatchObject({ status: 'miss' });
  });

  it('accepts a skipped verification artifact when merged work is green on main', async () => {
    const row = await checkVerificationRow(
      issueId,
      deps(pr(), artifact({ outcome: 'skipped', ranAt: '2026-10-04T06:00:00Z' })),
      { trackerClosed: false, landedWork: true, mainVerifyStatus: 'pass' },
    );

    expect(row.status).toBe('pass');
    expect(row.observed).toContain('verification artifact: skipped at 2026-10-04T06:00:00Z');
    expect(row.observed).toContain('stale non-terminal artifact');
  });

  describe('a verdict failed by a red CI test job (PAN-6178)', () => {
    const ciRed = (overrides: Partial<VerificationArtifact> = {}) => artifact({
      outcome: 'failed', failedCheck: 'test', ranAt: '2026-12-06T01:45:42.812Z', ciTestHead: 'f93a26d4', ...overrides,
    });
    const mergedHead = 'f93a26d4c0ffee00';
    const greenRollup = [
      { name: 'integrations', conclusion: 'SUCCESS' },
      { name: 'test-shard (1/4)', conclusion: 'SUCCESS' },
      { name: 'test', conclusion: 'SUCCESS' },
    ];

    it('passes when the PR\'s newest test checks on that head are green', async () => {
      const row = await checkVerificationRow(issueId, deps(pr({ headRefOid: mergedHead, statusCheckRollup: greenRollup } as Partial<IssuePullRequestData>), ciRed()));

      expect(row).toMatchObject({
        status: 'pass',
        observed: 'verification artifact: failed at 2026-12-06T01:45:42.812Z (test); the CI test job on f93a26d4 re-ran green, which supersedes that failure',
      });
    });

    it('stays failed while the test checks are red, on another head, or a skipped-only test job', async () => {
      const red = pr({ headRefOid: mergedHead, statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] } as Partial<IssuePullRequestData>);
      const moved = pr({ headRefOid: 'aaaaaaaa1111', statusCheckRollup: greenRollup } as Partial<IssuePullRequestData>);
      const skippedOnly = pr({ headRefOid: mergedHead, statusCheckRollup: [{ name: 'test', conclusion: 'SKIPPED' }] } as Partial<IssuePullRequestData>);

      for (const pullRequest of [red, moved, skippedOnly]) {
        expect(await checkVerificationRow(issueId, deps(pullRequest, ciRed()))).toMatchObject({ status: 'miss' });
      }
    });

    it('never reads a local test-gate failure, which carries no CI head, against the PR', async () => {
      const local = artifact({ outcome: 'failed', failedCheck: 'test' });
      const row = await checkVerificationRow(issueId, deps(pr({ headRefOid: mergedHead, statusCheckRollup: greenRollup } as Partial<IssuePullRequestData>), local));

      expect(row.status).toBe('miss');
    });

    it('is no verdict when the run skipped local gates, settled only by landed work green on main', async () => {
      const source = deps(pr({ headRefOid: mergedHead, statusCheckRollup: greenRollup } as Partial<IssuePullRequestData>), ciRed({ notRun: ['typecheck', 'lint'] }));

      expect(await checkVerificationRow(issueId, source)).toMatchObject({ status: 'miss' });
      const settled = await checkVerificationRow(issueId, source, { trackerClosed: false, landedWork: true, mainVerifyStatus: 'pass' });
      expect(settled.status).toBe('pass');
      expect(settled.observed).toContain('local gates were skipped (typecheck, lint)');
    });
  });

  it('reports absence when the forge answers that no PR exists', async () => {
    const empty = deps(null);
    for (const row of await Promise.all([checkReviewRow(issueId, empty), checkTestsRow(issueId, empty)])) {
      expect(row).toMatchObject({ status: 'miss', observed: 'no pull request found on the forge for this issue' });
    }
    expect(await checkVerificationRow(issueId, empty)).toMatchObject({
      status: 'miss',
      observed: 'no verification artifact in the workspace',
    });
  });

  it('reports a failed PR read with its error, never as absence', async () => {
    const failing: DodStatusRowDeps = {
      readPullRequest: () => { throw new Error('forge unavailable'); },
      readVerification: () => { throw new Error('workspace unavailable'); },
    };
    for (const row of await Promise.all([checkReviewRow(issueId, failing), checkTestsRow(issueId, failing)])) {
      expect(row).toMatchObject({ status: 'miss', observed: 'pull request read failed on the forge: forge unavailable' });
      expect(row.observed).not.toContain('no pull request found');
    }
    expect(await checkVerificationRow(issueId, failing)).toMatchObject({
      status: 'miss',
      observed: 'no verification artifact in the workspace',
    });
  });

  it('reports a PullRequestReadError message verbatim', async () => {
    const source: DodStatusRowDeps = {
      readPullRequest: () => { throw new PullRequestReadError(issueId, 'GitHub App PR lookup failed: 403'); },
      readVerification: () => null,
    };
    for (const row of await Promise.all([checkReviewRow(issueId, source), checkTestsRow(issueId, source)])) {
      expect(row).toMatchObject({
        status: 'miss',
        observed: 'pull request read failed on the forge after 2 attempts: GitHub App PR lookup failed: 403',
      });
    }
  });

  it('never settles or skips a failed PR read', async () => {
    const failing: DodStatusRowDeps = {
      readPullRequest: () => { throw new Error('forge unavailable'); },
      readVerification: () => null,
    };
    const settlement = { trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' as const };
    const landing = { strikeLanded: true };
    for (const row of await Promise.all([
      checkReviewRow(issueId, failing, settlement),
      checkTestsRow(issueId, failing, settlement),
      checkReviewRow(issueId, failing, undefined, landing),
      checkTestsRow(issueId, failing, undefined, landing),
    ])) {
      expect(row).toMatchObject({ status: 'miss' });
    }
  });

  it('misses the review of a strike without a pull request and skips its tests, naming the branch (PAN-8472)', async () => {
    const landing = { strikeLanded: true };
    const source = deps(null, null);

    for (const settlement of [undefined, { trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' as const }]) {
      expect(await checkReviewRow(issueId, source, settlement, landing)).toMatchObject({
        status: 'miss',
        observed: 'no pull request found on the forge for this issue; strike/pan-2715 landed without a pull request, so nobody reviewed it',
      });
      expect(await checkTestsRow(issueId, source, settlement, landing)).toMatchObject({
        status: 'skip',
        observed: 'no pull request found on the forge for this issue; strike/pan-2715 landed without a pull request, so there are no pull request checks; row 6 reads the checks of main',
      });
    }

    const verification = await checkVerificationRow(issueId, source, undefined, landing);
    expect(verification).toMatchObject({ status: 'skip' });
    expect(verification.observed).toContain('no verification gate runs on the strike path');
  });

  it('does not ask again about a strike that a person merged with the Merge button (PAN-8472)', async () => {
    const unreviewed = deps(pr({ reviewDecision: null } as Partial<IssuePullRequestData>));
    const mergedByPerson = vi.fn((_issueId: string, prNumber: number) => prNumber === 42);
    const landing = { strikeLanded: true };

    expect(await checkReviewRow(issueId, { ...unreviewed, mergedByPerson }, undefined, landing)).toMatchObject({
      status: 'skip', observed: 'PR #42 reviewDecision: none; strike/pan-2715 was merged by a person without a review',
    });
    expect(mergedByPerson).toHaveBeenCalledWith(issueId, 42);
    // Anything else that merged it without a review still misses, and so does a rejected one.
    expect(await checkReviewRow(issueId, { ...unreviewed, mergedByPerson: () => false }, undefined, landing)).toMatchObject({ status: 'miss' });
    const rejected = deps(pr({ reviewDecision: 'CHANGES_REQUESTED' } as Partial<IssuePullRequestData>));
    expect(await checkReviewRow(issueId, { ...rejected, mergedByPerson: () => true }, undefined, landing)).toMatchObject({ status: 'miss' });
  });

  it('misses a strike that was merged without an approving review, and judges its checks (PAN-8472)', async () => {
    const landing = { strikeLanded: true };
    const unreviewed = deps(pr({ reviewDecision: null, statusCheckRollup: [] } as Partial<IssuePullRequestData>));
    const closed = { trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' as const };

    for (const settlement of [undefined, closed]) {
      expect(await checkReviewRow(issueId, unreviewed, settlement, landing)).toMatchObject({
        status: 'miss', observed: 'PR #42 reviewDecision: none; strike/pan-2715 was merged without an approving review',
      });
    }
    // The checks follow the common path: none yet is a miss, and a closed issue with landed work settles it.
    expect(await checkTestsRow(issueId, unreviewed, undefined, landing)).toMatchObject({ status: 'miss' });
    expect(await checkTestsRow(issueId, unreviewed, closed, landing)).toMatchObject({ status: 'skip' });
  });

  it('keeps the rows blocking for a normal work-agent issue with no strike landing', async () => {
    const normal = deps(pr({ reviewDecision: null, statusCheckRollup: [] } as Partial<IssuePullRequestData>));
    for (const row of await Promise.all([checkReviewRow(issueId, normal), checkTestsRow(issueId, normal)])) {
      expect(row.status).toBe('miss');
      expect(row.observed).not.toContain('strike');
    }
  });

  it('takes the verdict that the forge produced for a strike', async () => {
    const landing = { strikeLanded: true };
    const approved = deps(pr(), artifact());
    expect(await checkReviewRow(issueId, approved, undefined, landing)).toMatchObject({ status: 'pass' });
    expect(await checkTestsRow(issueId, approved, undefined, landing)).toMatchObject({ status: 'pass' });

    // A review that rejected the work is a different fact from one never dispatched.
    const negative = deps(
      pr({ reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] } as Partial<IssuePullRequestData>),
      artifact({ outcome: 'failed' }),
    );
    expect(await checkReviewRow(issueId, negative, undefined, landing)).toMatchObject({ status: 'miss' });
    expect(await checkTestsRow(issueId, negative, undefined, landing)).toMatchObject({ status: 'miss' });
    expect(await checkVerificationRow(issueId, negative, undefined, landing)).toMatchObject({ status: 'miss' });
  });

  it('settles absent or pending verdicts after a tracker-closed issue has landed', async () => {
    const source = deps(pr({ reviewDecision: null, statusCheckRollup: [] } as Partial<IssuePullRequestData>), null);
    const settlement = { trackerClosed: true, landedWork: true, mainVerifyStatus: 'skip' as const };

    expect(await checkReviewRow(issueId, source, settlement)).toMatchObject({ status: 'skip' });
    expect(await checkTestsRow(issueId, source, settlement)).toMatchObject({ status: 'skip' });
    expect(await checkVerificationRow(issueId, source, settlement)).toMatchObject({ status: 'skip' });
  });

  it('does not settle review without both tracker closure and landed work', async () => {
    const source = deps(pr({ reviewDecision: null, statusCheckRollup: [] } as Partial<IssuePullRequestData>));
    const closedWithoutLanding = await checkReviewRow(issueId, source, {
      trackerClosed: true, landedWork: false, mainVerifyStatus: 'pass',
    });
    const openWithLanding = await checkReviewRow(issueId, source, {
      trackerClosed: false, landedWork: true, mainVerifyStatus: 'pass',
    });

    expect(closedWithoutLanding).toMatchObject({ status: 'miss' });
    expect(openWithLanding).toMatchObject({ status: 'miss' });
  });

  it('never supersedes a review the forge rejected', async () => {
    const row = await checkReviewRow(issueId, deps(pr({ reviewDecision: 'CHANGES_REQUESTED' })), {
      trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass',
    });

    expect(row).toMatchObject({ status: 'miss', observed: 'PR #42 reviewDecision: CHANGES_REQUESTED' });
  });

  it('supersedes red checks only when landed work is green on main', async () => {
    const source = deps(pr({ statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] } as Partial<IssuePullRequestData>));
    const green = await checkTestsRow(issueId, source, {
      trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass',
    });
    const unproved = await checkTestsRow(issueId, source, {
      trackerClosed: true, landedWork: true, mainVerifyStatus: 'skip',
    });

    expect(green).toMatchObject({ status: 'skip' });
    expect(unproved).toMatchObject({ status: 'miss' });
  });

  it('both rows skip with the merge-complete note when forge landing evidence is complete (PAN-5209)', async () => {
    const source = deps(null, null);
    const landing = {
      strikeLanded: false,
      forgeMerge: async () => ({
        repos: [
          { repoKey: 'fe', state: 'merged' as const, url: 'https://gitlab.com/x/-/merge_requests/121', reason: '' },
          { repoKey: 'myn-skills', state: 'no-branch-work' as const, reason: 'myn-skills: feature/pan-900 points at origin/main history' },
        ],
      }),
    };

    const review = await checkReviewRow(issueId, source, undefined, landing);
    expect(review).toMatchObject({
      status: 'skip',
      observed: 'no pull request found on the forge for this issue; forge merge complete: fe merged (https://gitlab.com/x/-/merge_requests/121), myn-skills no branch work; skipped — merged forge artifacts are landing evidence; the forge review decision is not read',
    });

    const tests = await checkTestsRow(issueId, source, undefined, landing);
    expect(tests).toMatchObject({
      status: 'skip',
      observed: 'no pull request found on the forge for this issue; forge merge complete: fe merged (https://gitlab.com/x/-/merge_requests/121), myn-skills no branch work; skipped — merged forge artifacts are landing evidence; forge check results are not read',
    });
  });

  it('both rows miss when forge landing evidence is unverifiable, even on the strike path (PAN-5209)', async () => {
    const source = deps(null, null);
    const landing = {
      strikeLanded: true,
      forgeMerge: async () => ({
        repos: [{ repoKey: 'fe', state: 'unverifiable' as const, reason: 'fe: merged-artifact lookup failed: glab mr list failed: 401' }],
      }),
    };

    const review = await checkReviewRow(issueId, source, undefined, landing);
    const tests = await checkTestsRow(issueId, source, undefined, landing);

    expect(review).toMatchObject({ status: 'miss' });
    expect(tests).toMatchObject({ status: 'miss' });
    expect(review.observed).toContain('forge merge evidence unavailable:');
    expect(tests.observed).toContain('forge merge evidence unavailable:');
  });

  it('both rows miss with the incomplete reason when a repo is unlanded (PAN-5209)', async () => {
    const source = deps(null, null);
    const landing = {
      strikeLanded: false,
      forgeMerge: async () => ({
        repos: [{ repoKey: 'fe', state: 'unlanded' as const, reason: 'fe: feature/min-1 is not on origin/main and has no merged review artifact' }],
      }),
    };

    const review = await checkReviewRow(issueId, source, undefined, landing);
    const tests = await checkTestsRow(issueId, source, undefined, landing);

    const expected = 'no pull request found on the forge for this issue; forge merge incomplete: fe: feature/min-1 is not on origin/main and has no merged review artifact';
    expect(review).toMatchObject({ status: 'miss', observed: expected });
    expect(tests).toMatchObject({ status: 'miss', observed: expected });
  });
});

describe('Definition-of-Done merged row', () => {
  const ctx = {
    issueId,
    projectPath: '/tmp/overdeck',
    github: { owner: 'eltmon', repo: 'overdeck', number: 2715 },
  };

  it('maps the existing merge verifier result without changing its verdict', async () => {
    const readBranchContainment = async () => ({ mergedWorkRefs: [], unmergedRefs: [], pointerRefs: [] });
    const pass = await checkMergedRow(ctx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['All commits merged to main']),
      readPullRequest: async () => ({}),
      readBranchContainment,
    });
    const miss = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', 'branch has 2 unmerged commit(s)'),
      readPullRequest: async () => ({}),
      readBranchContainment,
    });
    expect(pass).toMatchObject({ status: 'pass', observed: expect.stringContaining('All commits merged to main') });
    expect(miss).toMatchObject({ status: 'miss', observed: expect.stringContaining('2 unmerged commit') });
  });

  it('rejects branch absence when the forge proves no merge', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
    });

    expect(row).toMatchObject({
      status: 'miss',
      observed: expect.stringContaining('no merged forge artifact found'),
    });
  });

  it('accepts a deleted branch only with positive forge merge evidence', async () => {
    const artifacts = await checkMergedRow({ issueId, projectPath: '/tmp/overdeck' }, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [{ forge: 'github', url: 'https://github.com/eltmon/overdeck/pull/2720' }],
      readBranchContainment: async () => ({ mergedWorkRefs: [], unmergedRefs: [], pointerRefs: [] }),
    });
    const pullRequest = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({ number: 2720, state: 'MERGED', mergedAt: '2026-07-15T12:00:00Z' }),
      readMergedForgeArtifacts: async () => [],
    });

    expect(artifacts).toMatchObject({ status: 'pass', observed: expect.stringContaining('GitHub PR merged') });
    expect(pullRequest).toMatchObject({ status: 'pass', mergedAt: '2026-07-15T12:00:00Z' });
  });

  it('records a merged GitLab MR as branch-absence evidence', async () => {
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/mind-your-now' }, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readMergedForgeArtifacts: async () => [{
        forge: 'gitlab',
        id: '75',
        url: 'https://gitlab.com/acme/app/-/merge_requests/75',
      }],
    });

    expect(row.status).toBe('pass');
    expect(row.evidence).toBeUndefined();
    expect(row.observed).toContain('MR !75 merged (https://gitlab.com/acme/app/-/merge_requests/75)');
    expect(row.observed).not.toContain('non-PR landing');
    expect(row.observed).not.toContain('no merged forge artifact');
  });

  it('preserves MR details already returned by the merge verifier', async () => {
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/mind-your-now' }, {
      verifyMerged: async () => stepOk('close-out:verify-merged', [
        'fe: MR !75 is merged and feature/min-908 matches the merged MR head',
      ]),
      readPullRequest: async () => ({}),
    });

    expect(row).toMatchObject({
      status: 'pass',
      observed: expect.stringContaining('MR !75'),
    });
  });

  it('keeps branch-containment evidence when no merged forge artifact exists', async () => {
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/mind-your-now' }, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readMergedForgeArtifacts: async () => [],
      readBranchContainment: async () => ({
        mergedWorkRefs: ['fe:feature/min-908'],
        unmergedRefs: [],
        pointerRefs: [],
      }),
    });

    expect(row.evidence).toBe('branch-containment');
    expect(row.observed).toContain('non-PR landing (membership L2-work lens): fe:feature/min-908');
  });

  it('carries the contained strike head as reconciliation evidence', async () => {
    const head = 'a'.repeat(40);
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/overdeck' }, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readBranchContainment: async () => ({
        mergedWorkRefs: [`/tmp/overdeck:strike/${issueId.toLowerCase()}`],
        mergedWorkHeads: [{ ref: `/tmp/overdeck:strike/${issueId.toLowerCase()}`, head }],
        unmergedRefs: [],
        pointerRefs: [],
      }),
    });

    expect(row).toMatchObject({ evidence: 'branch-containment', containedStrikeHead: head });
  });

  it('reports unavailable merged-forge evidence without throwing', async () => {
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/mind-your-now' }, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readMergedForgeArtifacts: async () => { throw new Error('glab unavailable'); },
      readBranchContainment: async () => ({ mergedWorkRefs: [], unmergedRefs: [], pointerRefs: [] }),
    });

    expect(row.status).toBe('miss');
    expect(row.observed).toContain('forge artifact evidence unavailable: glab unavailable');
  });

  it('treats the existing idempotent skip as a pass', async () => {
    const row = await checkMergedRow({ issueId, projectPath: '/tmp/overdeck' }, {
      verifyMerged: async () => stepSkipped('close-out:verify-merged', ['Issue already closed on forge']),
      readPullRequest: async () => { throw new Error('must not read without GitHub context'); },
    });
    expect(row).toMatchObject({ status: 'pass', observed: 'Issue already closed on forge' });
  });

  it('adds forge merge time and commit metadata when available', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['Merge specialist confirmed merge completed']),
      readPullRequest: async (_ctx, branch) => {
        expect(branch).toBe('feature/pan-2715');
        return {
          number: 2720,
          state: 'MERGED',
          mergedAt: '2026-07-15T12:00:00Z',
          mergeCommit: { oid: 'deadbeef' },
        };
      },
    });
    expect(row).toMatchObject({
      status: 'pass',
      mergedAt: '2026-07-15T12:00:00Z',
      mergeCommit: 'deadbeef',
      observed: expect.stringContaining('PR #2720 MERGED at 2026-07-15T12:00:00Z'),
    });
  });

  it('keeps a git-verified pass when forge metadata lookup fails', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['All commits merged to main']),
      readPullRequest: async () => { throw new Error('gh timed out'); },
    });
    expect(row).toMatchObject({
      status: 'pass',
      observed: expect.stringContaining('forge metadata unavailable: gh timed out'),
    });
  });

  it('accepts branch work contained in main as a non-PR landing', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readBranchContainment: async () => ({
        mergedWorkRefs: ['frontend:feature/min-873'],
        unmergedRefs: [],
        pointerRefs: [],
      }),
    });

    expect(row).toMatchObject({
      status: 'pass',
      evidence: 'branch-containment',
      observed: expect.stringContaining('frontend:feature/min-873'),
    });
    expect(row.mergedAt).toBeUndefined();
    expect(row.mergeCommit).toBeUndefined();
  });

  it('does not accept containment while any issue branch remains unmerged', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readBranchContainment: async () => ({
        mergedWorkRefs: ['frontend:feature/min-873'],
        unmergedRefs: ['api:feature/min-873'],
        pointerRefs: [],
      }),
    });

    expect(row.status).toBe('miss');
    expect(row.evidence).toBeUndefined();
  });

  it('reports unavailable containment evidence and keeps the merged row missing', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepFailed('close-out:verify-merged', BRANCH_ABSENT_MERGE_ERROR),
      readPullRequest: async () => ({}),
      readMergedForgeArtifacts: async () => [],
      readBranchContainment: async () => { throw new Error('git unavailable'); },
    });

    expect(row).toMatchObject({
      status: 'miss',
      observed: expect.stringContaining('branch containment evidence unavailable: git unavailable'),
    });
  });

  it('records containment evidence when git verification passes without a merged PR', async () => {
    const readBranchContainment = vi.fn(async () => ({
      mergedWorkRefs: ['frontend:feature/pan-2715'],
      unmergedRefs: [],
      pointerRefs: [],
    }));
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['All commits merged to main']),
      readPullRequest: async () => ({}),
      readBranchContainment,
    });

    expect(row).toMatchObject({ status: 'pass', evidence: 'branch-containment' });
    expect(readBranchContainment).toHaveBeenCalledOnce();
  });

  it('does not record containment evidence when git verification passes with unmerged work', async () => {
    const row = await checkMergedRow(ctx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['Remote branch fully merged']),
      readPullRequest: async () => ({}),
      readBranchContainment: async () => ({
        mergedWorkRefs: ['frontend:feature/pan-2715'],
        unmergedRefs: ['api:feature/pan-2715'],
        pointerRefs: [],
      }),
    });

    expect(row.status).toBe('pass');
    expect(row.evidence).toBeUndefined();
  });

  it('describes branch containment as accepted merged-row evidence', () => {
    expect(DOD_ROWS.find(row => row.id === 'merged')?.expected)
      .toBe('PR merged on the forge (feature or strike head), or branch work contained in main (non-PR landing)');
  });
});

describe('Definition-of-Done post-merge row', () => {
  const ctx = {
    issueId,
    projectPath: '/tmp/overdeck',
    github: { owner: 'eltmon', repo: 'overdeck', number: 2715 },
  };
  const clearAgents = () => [];
  const aliveAgent = async () => ({ alive: true as const, paneAlive: true });

  it.each([
    ['pass', []],
    ['miss', [{ id: 'agent-pan-1', issueId: ctx.issueId, role: 'work' as const, status: 'running' as const }]],
  ])('gives row 5 a %s for an issue that another issue\'s pull request closed (PAN-7265)', async (status, agents) => {
    const deps = { readCanonicalState: async () => 'todo' as const, readMergedAt: async () => undefined, listAgents: () => agents, isAlive: async () => ({ alive: true }) as never };
    const merged = { status: 'pass' as const };
    const row = await checkPostMergeRow(ctx, merged, deps, { closing: { pr: { number: 7230 } } });
    expect(row.status).toBe(status);
    expect(row.observed).toContain('landed through PR #7230 of another issue');
    // Without a proven merge the closing pull request says nothing.
    expect((await checkPostMergeRow(ctx, { status: 'miss' }, deps, { closing: { pr: { number: 7230 } } })).status).toBe('miss');
  });

  it('passes when the issue is verifying on main and issue agents are stopped', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'pass', observed: expect.stringContaining('no running work/planning agents') });
  });

  it('misses and names running work or planning agents', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [
        { id: 'agent-pan-2715', issueId, role: 'work', status: 'running' },
        { id: 'planning-pan-2715', issueId, role: 'plan', status: 'starting' },
      ],
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('agent-pan-2715');
    expect(row.observed).toContain('planning-pan-2715');
  });

  it('misses when neither canonical state nor merge status proves lifecycle completion', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'in_review',
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'miss', observed: expect.stringContaining('canonical state: in_review') });
  });

  // PAN-3188 (row 5): terminal canonical states settle the row — 'done' proves
  // the lifecycle already ran; 'canceled' makes it moot. Without this, every
  // re-evaluated terminal issue wedges on the transient verifying_on_main marker.
  it('passes on terminal canonical state done with no running agents', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'done',
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'pass', observed: expect.stringContaining('terminal canonical state: done') });
  });

  it('skips on terminal canonical state canceled', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'canceled',
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'skip', observed: expect.stringContaining('terminal canonical state: canceled') });
  });

  it('still misses on terminal state done while a work agent runs', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'done',
      readMergedAt: () => undefined,
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'miss' });
  });

  it('turns canonical-state probe failures into an observed miss', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => { throw new Error('gh timed out'); },
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });
    expect(row).toMatchObject({ status: 'miss', observed: expect.stringContaining('gh timed out') });
  });

  it('waives the unobservable lifecycle half for a quiescent non-PR landing', async () => {
    const merged = {
      ...DOD_ROWS.find(row => row.id === 'merged')!,
      status: 'pass' as const,
      observed: 'branch work contained',
      evidence: 'branch-containment' as const,
    };
    const row = await checkPostMergeRow(ctx, merged, {
      readCanonicalState: async () => 'in_review',
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });

    expect(row).toMatchObject({
      status: 'pass',
      observed: expect.stringContaining('post-merge lifecycle not applicable'),
    });
  });

  it('keeps a containment-evidenced landing blocked while an issue agent runs', async () => {
    const merged = {
      ...DOD_ROWS.find(row => row.id === 'merged')!,
      status: 'pass' as const,
      observed: 'branch work contained',
      evidence: 'branch-containment' as const,
    };
    const row = await checkPostMergeRow(ctx, merged, {
      readCanonicalState: async () => 'in_review',
      readMergedAt: () => undefined,
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: aliveAgent,
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('agent-pan-2715');
  });

  it('marks the work-agent handoff skipped-by-strike for a quiescent strike landing', async () => {
    // PAN-3180: `postMergeLifecycle()` is the work-agent handoff. A strike has no
    // work agent to pause and the Deacon owns its landing, so the marker this row
    // looks for is never written and its absence is not evidence of a gap.
    const row = await checkPostMergeRow(ctx, { id: 'merged', num: 4, status: 'pass', expected: '', observed: '', containedStrikeHead: 'abc1234' }, {
      readCanonicalState: async () => 'in_review',
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    });

    expect(row).toMatchObject({ status: 'skip' });
    expect(row.observed).toContain('strike landing');
    expect(row.observed).toContain('not the strike path');
    expect(row.observed).toContain('no running work/planning agents');
  });

  it('keeps a strike landing blocked while an issue work agent is still running', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'in_review',
      readMergedAt: () => undefined,
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      readStrikeLanded: () => true,
      isAlive: aliveAgent,
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('agent-pan-2715');
  });

  it('prefers the observed work-agent lifecycle over the strike waiver when both are present', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: clearAgents,
      readStrikeLanded: () => true,
      isAlive: aliveAgent,
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).not.toContain('strikeLandingState');
  });

  it('passes when stored-running agents have no live pane (PAN-4324)', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [
        { id: 'agent-pan-2715', issueId, role: 'work', status: 'running' },
        { id: 'planning-pan-2715', issueId, role: 'plan', status: 'running' },
      ],
      isAlive: async () => ({ alive: false, reason: 'no-session' }),
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('no running work/planning agents');
    expect(row.observed).toContain('stored running, not live: agent-pan-2715, planning-pan-2715');
  });

  it('misses when a stored-running agent is really live', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: async () => ({ alive: true, paneAlive: true, backendState: 'idle' }),
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('running agents: agent-pan-2715');
  });

  it('misses when liveness is indeterminate', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: async () => ({ alive: false, reason: 'runtime-indeterminate' }),
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('liveness indeterminate: agent-pan-2715');
    expect(row.observed).not.toContain('running agents:');
  });

  it('treats a thrown liveness probe as indeterminate', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: async () => { throw new Error('herdr socket unreachable'); },
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('liveness indeterminate: agent-pan-2715');
    expect(row.observed).not.toContain('post-merge evidence unavailable');
  });

  it('passes terminal state done when the stored-running agent exited', async () => {
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'done',
      readMergedAt: () => undefined,
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: async () => ({ alive: false, reason: 'pane-dead' }),
    });

    expect(row).toMatchObject({ status: 'pass' });
  });

  it('does not probe stored-stopped agents', async () => {
    const isAliveSpy = vi.fn();
    const row = await checkPostMergeRow(ctx, undefined, {
      readCanonicalState: async () => 'verifying_on_main',
      readMergedAt: () => '2026-07-15T12:00:00Z',
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'stopped' }],
      isAlive: isAliveSpy,
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(isAliveSpy).not.toHaveBeenCalled();
  });

  // PAN-5225: a non-GitHub-tracked issue has no canonical state and no PR
  // mergedAt, so complete merged forge artifacts stand in for mergedAt.
  const nonGitHubCtx = { issueId, projectPath: '/tmp/overdeck' };

  it('passes a non-GitHub issue whose forge merge evidence is complete', async () => {
    const row = await checkPostMergeRow(nonGitHubCtx, undefined, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    }, {
      forgeMerge: async () => ({ repos: [{ repoKey: 'fe', state: 'merged', url: 'u', reason: '' }] }),
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('forge merge complete: fe merged (u)');
    expect(row.observed).toContain('merged forge artifacts stand in for the PR mergedAt');
  });

  it('still misses when the forge merge evidence is incomplete', async () => {
    const row = await checkPostMergeRow(nonGitHubCtx, undefined, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    }, {
      forgeMerge: async () => ({ repos: [{ repoKey: 'openclaw-plugin', state: 'unlanded', reason: 'openclaw-plugin: feature/min-1139 is not on origin/main and has no merged review artifact' }] }),
    });

    expect(row).toMatchObject({
      status: 'miss',
      observed: 'canonical state unavailable; PR mergedAt: not merged; no running work/planning agents',
    });
  });

  it('misses when a live work agent blocks despite complete forge evidence', async () => {
    const row = await checkPostMergeRow(nonGitHubCtx, undefined, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: () => [{ id: 'agent-pan-2715', issueId, role: 'work', status: 'running' }],
      isAlive: aliveAgent,
    }, {
      forgeMerge: async () => ({ repos: [{ repoKey: 'fe', state: 'merged', url: 'u', reason: '' }] }),
    });

    expect(row).toMatchObject({ status: 'miss' });
    // PAN-5863: the blocker comes first, so a shortened message still names it.
    expect(row.observed).toMatch(/^running agents: agent-pan-2715; /);
    expect(row.observed).toContain('forge merge complete: fe merged (u)');
  });

  // PAN-5863: MIN-1203's shape — no merge request in the primary repo.
  it('passes a polyrepo issue whose primary repo has no branch work and whose other members merged', async () => {
    const row = await checkPostMergeRow(nonGitHubCtx, undefined, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    }, {
      forgeMerge: async () => ({
        repos: [
          { repoKey: 'fe', state: 'no-branch-work', reason: 'fe: no feature/min-1203 branch' },
          { repoKey: 'api', state: 'merged', url: 'mr/124', reason: '' },
          { repoKey: 'infra', state: 'merged', url: 'mr/30', reason: '' },
        ],
      }),
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('fe no branch work, api merged (mr/124), infra merged (mr/30)');
  });

  it('misses a polyrepo issue when one member with branch work is unmerged', async () => {
    const row = await checkPostMergeRow(nonGitHubCtx, undefined, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: clearAgents,
      isAlive: aliveAgent,
    }, {
      forgeMerge: async () => ({
        repos: [
          { repoKey: 'api', state: 'merged', url: 'mr/124', reason: '' },
          { repoKey: 'infra', state: 'unlanded', reason: 'infra: not on origin/main' },
        ],
      }),
    });

    expect(row).toMatchObject({ status: 'miss' });
  });
});

describe('Definition-of-Done main-verification row', () => {
  const ctx = {
    issueId,
    projectPath: '/tmp/overdeck',
    github: { owner: 'eltmon', repo: 'overdeck', number: 2715 },
  };
  const required = ['test', 'lint', 'build (22)', 'reject-planning-paths'];
  const runs = (names: string[], successful: string[] = names) => ({
    total: names.length,
    names,
    successful,
    failed: names.filter(name => !successful.includes(name)),
    pending: [],
  });

  it('passes when every named required check is present and successful', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs([...required, 'Mintlify Deployment']),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => { throw new Error('must not run'); },
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('required checks concluded successfully on abc123: test, lint, build (22), reject-planning-paths');
  });

  it('misses when a named required check fails', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs(required, required.filter(check => check !== 'test')),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [],
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('required checks not successful: test');
  });

  it('misses an absent required check when only Mintlify Deployment is present', async () => {
    const row = await checkMainVerifyRow(ctx, 'd20c97c4', {
      readCheckRuns: async () => runs(['Mintlify Deployment']),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [],
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('missing required checks on d20c97c4: test, lint, build (22), reject-planning-paths');
  });

  it('keeps the no-merge-commit skip path unchanged', async () => {
    const row = await checkMainVerifyRow(ctx, undefined, {
      readCheckRuns: async () => { throw new Error('must not run'); },
      readRequiredChecks: async () => { throw new Error('must not run'); },
      readContainingDefaultBranchCommits: async () => { throw new Error('must not run'); },
    });

    expect(row).toMatchObject({ status: 'skip', observed: expect.stringContaining('no merge commit resolvable') });
  });

  it('turns check-run read failures into an observed miss', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => { throw new Error('rate limited'); },
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [],
    });
    expect(row).toMatchObject({ status: 'miss', observed: expect.stringContaining('rate limited') });
  });

  // PAN-3202: a merge that lands inside a red-main window can never green its own
  // checks, so a later green default-branch head containing it is accepted.
  it('passes on a later default-branch run with every required check green', async () => {
    const checkRuns = new Map([
      ['mergecommit', runs(required, required.filter(check => check !== 'test'))],
      ['tip', runs(required, required.filter(check => check !== 'test'))],
      ['greenhead', runs(required)],
    ]);
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => checkRuns.get(commit) ?? runs([]),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => ['tip', 'greenhead'],
    });
    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('required checks not successful: test');
    expect(row.observed).toContain('verified on main by later green CI run greenhead containing the merge');
  });

  it('finds descendant default-branch candidates when a batch merge arrives through a promote commit second parent', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'pan-3628-dod-gate-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
    const commit = (message: string) => {
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', message]);
      return git(['rev-parse', 'HEAD']);
    };

    try {
      git(['init', '--quiet', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      writeFileSync(join(repo, 'history.txt'), 'base\n', 'utf-8');
      commit('base');

      git(['checkout', '--quiet', '-b', 'feature/pan-3628']);
      writeFileSync(join(repo, 'history.txt'), 'feature\n', 'utf-8');
      const featureCommit = commit('feature work');

      git(['checkout', '--quiet', '-b', 'uat/pan-3628', 'main']);
      git(['merge', '--quiet', '--no-ff', 'feature/pan-3628', '-m', 'batch merge']);
      const batchMerge = git(['rev-parse', 'HEAD']);

      git(['checkout', '--quiet', 'main']);
      git(['merge', '--quiet', '--no-ff', 'uat/pan-3628', '-m', 'promote batch']);
      const promoteCommit = git(['rev-parse', 'HEAD']);
      writeFileSync(join(repo, 'history.txt'), 'post-promote\n', 'utf-8');
      const laterMainCommit = commit('post-promote main commit');

      // PAN-4618 critique finding 1: a bookkeeping commit lands on top of the
      // promote merge (no pathspec filters it out of readContainingDefaultBranchCommits).
      mkdirSync(join(repo, '.pan', 'backlog'), { recursive: true });
      writeFileSync(join(repo, '.pan', 'backlog', 'sequence.md'), 'queue\n', 'utf-8');
      const bookkeepingCommit = commit('chore(workspace): backlog sequence');
      git(['update-ref', 'refs/remotes/origin/main', bookkeepingCommit]);

      const fixtureCtx = { ...ctx, projectPath: repo };
      expect(await readContainingDefaultBranchCommits(fixtureCtx, batchMerge))
        .toEqual([bookkeepingCommit, laterMainCommit, promoteCommit]);

      const probed: string[] = [];
      const checkRuns = new Map([
        [batchMerge, runs(required, required.filter(check => check !== 'test'))],
        [bookkeepingCommit, runs(['reject-planning-paths'])],
        [laterMainCommit, runs(required, required.filter(check => check !== 'test'))],
        [promoteCommit, runs(required)],
      ]);
      const row = await checkMainVerifyRow(fixtureCtx, batchMerge, {
        readCheckRuns: async (_ctx, commitSha) => {
          probed.push(commitSha);
          return checkRuns.get(commitSha) ?? runs([]);
        },
        readRequiredChecks: async () => required,
      });

      expect(probed).toEqual([batchMerge, bookkeepingCommit, laterMainCommit, promoteCommit]);
      expect(probed).not.toContain(featureCommit);
      expect(row).toMatchObject({ status: 'pass' });
      expect(row.observed).toContain(`verified on main by later green CI run ${promoteCommit} containing the merge`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  /**
   * PAN-6591: a merge-commit tip (as from `git pull --no-rebase`) whose
   * first parent is a bookkeeping commit and whose second parent is a green
   * CI commit. Shared by the WI-1 candidate-list test and the WI-4
   * end-to-end provenance tests.
   */
  function buildMergeTipFixture() {
    const repo = mkdtempSync(join(tmpdir(), 'pan-6591-dod-gate-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
    let tick = 0;
    const datedEnv = () => {
      tick += 1;
      const date = `2026-12-14T00:00:${String(tick).padStart(2, '0')}Z`;
      return { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    };
    const commit = (message: string) => {
      git(['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', message], { cwd: repo, env: datedEnv() });
      return git(['rev-parse', 'HEAD']);
    };

    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'history.txt'), 'base\n', 'utf-8');
    const base = commit('base');

    writeFileSync(join(repo, 'history.txt'), 'merge\n', 'utf-8');
    const mergeCommit = commit('merge commit (PAN-6591)');

    writeFileSync(join(repo, 'history.txt'), 'cancelled\n', 'utf-8');
    const cancelledCommit = commit('cancelled CI commit');

    writeFileSync(join(repo, 'history.txt'), 'green\n', 'utf-8');
    const greenCommit = commit('green CI commit');

    git(['checkout', '--quiet', '-b', 'local', base]);
    mkdirSync(join(repo, '.pan'), { recursive: true });
    writeFileSync(join(repo, '.pan', 'order.md'), 'queue\n', 'utf-8');
    const bookkeepingCommit = commit('chore(workspace): bookkeeping');

    execFileSync('git', ['merge', '--quiet', '--no-ff', 'main', '-m', 'Merge branch main'], {
      cwd: repo,
      env: datedEnv(),
    });
    const mergeTip = git(['rev-parse', 'HEAD']);
    git(['update-ref', 'refs/remotes/origin/main', mergeTip]);

    return {
      repo,
      fixtureCtx: { ...ctx, projectPath: repo },
      mergeCommit,
      cancelledCommit,
      greenCommit,
      bookkeepingCommit,
      mergeTip,
    };
  }

  it('lists a merge-commit tip and its green second parent, never a first-parent commit that predates the merge (PAN-6591)', async () => {
    const fixture = buildMergeTipFixture();
    try {
      expect(await readContainingDefaultBranchCommits(fixture.fixtureCtx, fixture.mergeCommit))
        .toEqual([fixture.mergeTip, fixture.greenCommit, fixture.cancelledCommit]);
      expect(await readContainingDefaultBranchCommits(fixture.fixtureCtx, fixture.mergeCommit))
        .not.toContain(fixture.bookkeepingCommit);
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true });
    }
  });

  it('passes through a green second-parent commit with main-push provenance when the origin/main tip is a merge commit (PAN-6591)', async () => {
    const fixture = buildMergeTipFixture();
    try {
      const probed: string[] = [];
      const checkRuns = new Map([
        [fixture.mergeCommit, runs(required, [])],
        [fixture.cancelledCommit, runs(required, [])],
        [fixture.greenCommit, runs(required)],
        [fixture.mergeTip, runs([])],
        [fixture.bookkeepingCommit, runs([])],
      ]);
      const row = await checkMainVerifyRow(fixture.fixtureCtx, fixture.mergeCommit, {
        readCheckRuns: async (_ctx, sha) => {
          probed.push(sha);
          return checkRuns.get(sha) ?? runs([]);
        },
        readRequiredChecks: async () => required,
        confirmMainProvenance: (c, m, sha) => confirmMainPushProvenance(c, m, sha, {
          ...defaultMainProvenanceDeps,
          countMainPushRuns: async (_c, s) => (s === fixture.greenCommit ? 1 : 0),
        }),
      });

      expect(row).toMatchObject({ status: 'pass' });
      expect(row.observed).toContain(`verified on main by later green CI run ${fixture.greenCommit} containing the merge`);
      expect(probed).toEqual([fixture.mergeCommit, fixture.mergeTip, fixture.greenCommit]);
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true });
    }
  });

  it('rejects a green second-parent commit without main-push provenance (PAN-6591)', async () => {
    const fixture = buildMergeTipFixture();
    try {
      const checkRuns = new Map([
        [fixture.mergeCommit, runs(required, [])],
        [fixture.cancelledCommit, runs(required, [])],
        [fixture.greenCommit, runs(required)],
        [fixture.mergeTip, runs([])],
        [fixture.bookkeepingCommit, runs([])],
      ]);
      const row = await checkMainVerifyRow(fixture.fixtureCtx, fixture.mergeCommit, {
        readCheckRuns: async (_ctx, sha) => checkRuns.get(sha) ?? runs([]),
        readRequiredChecks: async () => required,
        confirmMainProvenance: (c, m, sha) => confirmMainPushProvenance(c, m, sha, {
          ...defaultMainProvenanceDeps,
          countMainPushRuns: async () => 0,
        }),
      });

      expect(row).toMatchObject({ status: 'miss' });
      expect(row.observed).toContain('green candidate(s) skipped: not CI-tested as a push to main');
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true });
    }
  });

  it('probes at most the five newest containing commits', async () => {
    const probed: string[] = [];
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => {
        if (commit !== 'mergecommit') probed.push(commit);
        return runs(required, []);
      },
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () =>
        Array.from({ length: 9 }, (_unused, index) => `head-${index}`),
    });
    expect(probed).toEqual(['head-0', 'head-1', 'head-2', 'head-3', 'head-4']);
    expect(row).toMatchObject({ status: 'miss' });
  });

  // PAN-4618: most default-branch commits are bookkeeping pushes CI skips
  // entirely, so a run of them above the merge must not exhaust the probe
  // budget before a real CI-bearing candidate is reached.
  it('skips later candidates without a CI run and finds the green run below them', async () => {
    const probed: string[] = [];
    const bookkeeping = ['bk1', 'bk2', 'bk3', 'bk4', 'bk5', 'bk6'];
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => {
        if (commit !== 'mergecommit') probed.push(commit);
        if (commit === 'mergecommit') return runs(required, required.filter(check => check !== 'test'));
        return bookkeeping.includes(commit) ? runs(['reject-planning-paths']) : runs(required);
      },
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [...bookkeeping, 'green'],
    });
    expect(probed).toEqual([...bookkeeping, 'green']);
    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('verified on main by later green CI run green containing the merge');
  });

  it('counts only CI-bearing candidates toward the five-probe budget', async () => {
    const probed: string[] = [];
    const failing = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => {
        if (commit !== 'mergecommit') probed.push(commit);
        return runs(required, required.filter(check => check !== 'test'));
      },
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [...failing, 'green'],
    });
    expect(probed).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
    expect(probed).not.toContain('f6');
    expect(probed).not.toContain('green');
    expect(row).toMatchObject({ status: 'miss' });
  });

  // PAN-4618 critique finding 2: a mixed push (code + bookkeeping in the same
  // commit) still carries the CI run, so its own tip is accepted directly.
  it("accepts a mixed push's bookkeeping tip that carries the CI run", async () => {
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => (commit === 'bkTip' ? runs(required) : runs(['reject-planning-paths'])),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => ['bkTip', 'codeC'],
    });
    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('verified on main by later green CI run bkTip containing the merge');
  });

  // PAN-5663: a project with no main_verify_required_checks and no branch
  // protection resolves to all-checks mode, so row 6 no longer demands
  // Overdeck's own job names from every other project.
  const unsetProjectReadRequiredChecks = async () =>
    resolveMainVerifyChecks({ name: 'botstogether', path: '/tmp/bt' } as ProjectConfig, 'eltmon/botstogether');

  it('T1: all-checks mode passes when the only check run on the merge commit succeeded', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs(['test']),
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits: async () => { throw new Error('must not run'); },
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('all 1 check run(s) on abc123 passed');
  });

  it('T2: all-checks mode misses a failed check run on the merge commit with no later commits', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs(['test'], []),
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits: async () => [],
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('check runs not successful on abc123: test');
    expect(row.observed).toContain('main_verify_required_checks');
  });

  it('T3: all-checks mode misses zero check runs on the merge commit with no later commits', async () => {
    const readContainingDefaultBranchCommits = vi.fn(async () => []);
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs([]),
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits,
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('no check runs reported on abc123');
    expect(row.observed).toContain('no later default-branch commit contains the merge');
    expect(readContainingDefaultBranchCommits).toHaveBeenCalledTimes(1);
  });

  it('T4: all-checks mode passes via a later candidate once a bookkeeping candidate is skipped', async () => {
    const checkRuns = new Map([
      ['mergecommit', runs(['test'], [])],
      ['bk', runs(['reject-planning-paths'])],
      ['green', runs(['test'])],
    ]);
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => checkRuns.get(commit) ?? runs([]),
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits: async () => ['bk', 'green'],
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('verified on main by later green CI run green containing the merge');
  });

  it('T5: all-checks mode misses a still-pending check run on the merge commit', async () => {
    const pending: CommitCheckRuns = { total: 1, names: ['test'], successful: [], failed: [], pending: ['test'] };
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => pending,
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits: async () => [],
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('check runs still running on abc123: test');
  });

  it('T6: a named-mode miss now also names the main_verify_required_checks setting', async () => {
    const row = await checkMainVerifyRow(ctx, 'abc123', {
      readCheckRuns: async () => runs(required, required.filter(check => check !== 'test')),
      readRequiredChecks: async () => required,
      readContainingDefaultBranchCommits: async () => [],
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('main_verify_required_checks');
  });

  it('T7: all-checks mode passes through a later commit when the merge carried zero check runs', async () => {
    const checkRuns = new Map([
      ['mergecommit', runs([])],
      ['empty', runs([])],
      ['tip', runs(['test'])],
    ]);
    const row = await checkMainVerifyRow(ctx, 'mergecommit', {
      readCheckRuns: async (_ctx, commit) => checkRuns.get(commit) ?? runs([]),
      readRequiredChecks: unsetProjectReadRequiredChecks,
      readContainingDefaultBranchCommits: async () => ['empty', 'tip'],
    });

    expect(row).toMatchObject({ status: 'pass' });
    expect(row.observed).toContain('later green CI run tip');
  });
});

describe('Definition-of-Done deploy row', () => {
  const ctx = { issueId, projectPath: '/repo/overdeck' };
  const merge = { mergedAt: '2026-07-15T12:00:00Z', mergeCommit: 'abcdef123456' };
  const baseDeps = {
    dashboardUrl: () => 'http://localhost:3011',
    readJson: async (url: string) => {
      expect(url).toBe('http://localhost:3011/api/health');
      return {
        repoRoot: '/repo/overdeck',
        buildCommit: 'fedcba654321',
        builtAt: '2026-07-15T12:01:00Z',
      };
    },
    commitContains: async () => true,
  };

  it('preserves old-server health behavior when the canonical live build contains the merge commit', async () => {
    const commitContains = vi.fn(async () => true);
    const row = await checkDeployRow(ctx, merge, {
      ...baseDeps,
      commitContains,
    });
    expect(commitContains.mock.calls).toEqual([
      ['/repo/overdeck', 'fedcba654321', 'origin/main'],
      ['/repo/overdeck', 'abcdef123456', 'fedcba654321'],
    ]);
    expect(row).toMatchObject({ status: 'pass', observed: 'build commit fedcba65 contains merge abcdef12' });
  });

  it('misses when a newer rebuild comes from a sibling commit that does not contain the merge', async () => {
    const row = await checkDeployRow(ctx, merge, {
      ...baseDeps,
      readJson: async () => ({
        repoRoot: '/repo/overdeck',
        buildCommit: 'sibling987654',
        builtAt: '2026-07-15T12:05:00Z',
      }),
      commitContains: async (_repoRoot, _ancestor, descendant) => descendant === 'origin/main',
    });
    expect(row).toMatchObject({
      status: 'miss',
      observed: 'build commit sibling9 does not contain merge abcdef12',
    });
  });

  it('misses a dirty live build before checking commit ancestry', async () => {
    const commitContains = vi.fn(async () => true);
    const row = await checkDeployRow(ctx, merge, {
      ...baseDeps,
      readJson: async () => ({
        repoRoot: '/repo/overdeck',
        buildCommit: 'dirty9876543',
        buildDirty: true,
      }),
      commitContains,
    });

    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('dirty working tree');
    expect(row.observed).toContain('pan reload');
    expect(commitContains).not.toHaveBeenCalled();
  });

  it('misses when the live build commit is not an ancestor of origin/main', async () => {
    const commitContains = vi.fn(async () => false);
    const row = await checkDeployRow(ctx, merge, {
      ...baseDeps,
      readJson: async () => ({
        repoRoot: '/repo/overdeck',
        buildCommit: 'local9876543',
        buildDirty: false,
      }),
      commitContains,
    });

    expect(commitContains).toHaveBeenCalledOnce();
    expect(commitContains).toHaveBeenCalledWith('/repo/overdeck', 'local9876543', 'origin/main');
    expect(row).toMatchObject({ status: 'miss' });
    expect(row.observed).toContain('not an ancestor of origin/main');
    expect(row.observed).toContain('pan reload');
    expect(row.observed).not.toContain('does not contain merge');
  });

  it('misses when the live server does not expose a build commit', async () => {
    const row = await checkDeployRow(ctx, merge, {
      ...baseDeps,
      readJson: async () => ({ repoRoot: '/repo/overdeck' }),
    });
    expect(row).toMatchObject({ status: 'miss', observed: expect.stringContaining('did not report buildCommit') });
  });

  it('skips deploy ancestry before reading dashboard health when the merged row missed without a merge commit', async () => {
    const dashboardUrl = vi.fn(baseDeps.dashboardUrl);
    const readJson = vi.fn(baseDeps.readJson);
    const commitContains = vi.fn(baseDeps.commitContains);
    const row = await checkDeployRow(ctx, { mergedRowStatus: 'miss' }, {
      dashboardUrl,
      readJson,
      commitContains,
    });

    expect(row).toMatchObject({
      status: 'skip',
      observed: 'no merge commit resolved because the merged row missed — deploy ancestry depends on row 4; build ancestry unchecked',
    });
    expect(dashboardUrl).not.toHaveBeenCalled();
    expect(readJson).not.toHaveBeenCalled();
    expect(commitContains).not.toHaveBeenCalled();
  });

  it('skips before reading dashboard health when the merged row passed without a merge commit and main-verify skipped (PAN-3188)', async () => {
    const dashboardUrl = vi.fn(baseDeps.dashboardUrl);
    const readJson = vi.fn(baseDeps.readJson);
    const commitContains = vi.fn(baseDeps.commitContains);
    const row = await checkDeployRow(ctx, { mergedRowStatus: 'pass', mainVerifyRowStatus: 'skip' }, {
      dashboardUrl,
      readJson,
      commitContains,
    });

    expect(row).toMatchObject({
      status: 'skip',
      observed: expect.stringContaining('no merge commit resolvable'),
    });
    expect(dashboardUrl).not.toHaveBeenCalled();
    expect(readJson).not.toHaveBeenCalled();
    expect(commitContains).not.toHaveBeenCalled();
  });

  it('still misses when the merged row passed without a merge commit but main-verify did not skip', async () => {
    const dashboardUrl = vi.fn(baseDeps.dashboardUrl);
    const readJson = vi.fn(baseDeps.readJson);
    const commitContains = vi.fn(baseDeps.commitContains);
    const row = await checkDeployRow(ctx, { mergedRowStatus: 'pass', mainVerifyRowStatus: 'pass' }, {
      dashboardUrl,
      readJson,
      commitContains,
    });

    expect(row).toMatchObject({
      status: 'miss',
      observed: 'merged row passed without a resolvable merge commit; build ancestry cannot be checked',
    });
    expect(dashboardUrl).not.toHaveBeenCalled();
    expect(readJson).not.toHaveBeenCalled();
    expect(commitContains).not.toHaveBeenCalled();
  });

  it('skips another project and misses an unreachable dashboard', async () => {
    vi.useFakeTimers();
    try {
      const otherProject = await checkDeployRow(ctx, merge, {
        ...baseDeps,
        readJson: async () => ({ repoRoot: '/repo/other', buildCommit: 'fedcba654321' }),
      });
      const readJson = vi.fn(async () => { throw new Error('connection refused'); });
      const pending = checkDeployRow(ctx, merge, { ...baseDeps, readJson });
      await vi.advanceTimersByTimeAsync(4000);
      const unreachable = await pending;
      expect(otherProject).toMatchObject({ status: 'skip', observed: expect.stringContaining('not this project') });
      expect(unreachable).toMatchObject({ status: 'miss' });
      expect(unreachable.observed).toContain('dashboard not reachable');
      expect(unreachable.observed).toContain('after 3 attempts');
      expect(readJson).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // PAN-4543: the dashboard event loop stalls 4-5 s after a close-out; a probe
  // that answers on a later attempt proves the deploy.
  it('passes when the health probe answers on its third attempt', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const readJson = async (url: string) => {
        calls += 1;
        if (calls < 3) throw new Error('The operation was aborted due to timeout');
        return baseDeps.readJson(url);
      };
      const pending = checkDeployRow(ctx, merge, { ...baseDeps, readJson });
      await vi.advanceTimersByTimeAsync(4000);
      expect(await pending).toMatchObject({ status: 'pass' });
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('assembled Definition-of-Done gate', () => {
  const ctx = { issueId, projectPath: '/repo/overdeck' };
  const makeRow = (id: DodRowId, status: DodRowResult['status'] = 'pass'): DodRowResult => {
    const def = DOD_ROWS.find(row => row.id === id)!;
    return { ...def, status, observed: `${id} observed` };
  };
  const deps = (deployStatus: DodRowResult['status'] = 'pass') => ({
    review: async () => makeRow('review'),
    tests: async () => makeRow('tests'),
    verification: async () => makeRow('verification'),
    merged: async () => ({ ...makeRow('merged'), mergedAt: '2026-07-15T12:00:00Z', mergeCommit: 'abc123' }),
    postMerge: async () => makeRow('post-merge'),
    mainVerify: async (_ctx: unknown, commit?: string) => {
      expect(commit).toBe('abc123');
      return makeRow('main-verify');
    },
    ship: async () => makeRow('ship', 'skip'),
    deploy: async (_ctx: unknown, merge: {
      mergedAt?: string;
      mergeCommit?: string;
      mergedRowStatus?: DodRowResult['status'];
      mainVerifyRowStatus?: DodRowResult['status'];
    }) => {
      expect(merge).toEqual({
        mergedAt: '2026-07-15T12:00:00Z',
        mergeCommit: 'abc123',
        mergedRowStatus: 'pass',
        mainVerifyRowStatus: 'pass',
      });
      return makeRow('deploy', deployStatus);
    },
    trackerClosed: async () => false,
    openEpic: async () => false,
    now: () => '2026-07-15T13:00:00Z',
  });

  it('runs rows one through eight in canonical order and passes a green gate', async () => {
    const gate = await evaluateDodGate(ctx, {}, deps());
    expect(gate.passed).toBe(true);
    expect(gate.rows.map(row => row.id)).toEqual(DOD_ROWS.slice(0, 8).map(row => row.id));
  });

  // PAN-5279: an epic lands in slices; a merged slice PR is not the epic landing.
  it('close-out refuses an open epic without an override', async () => {
    const gate = await evaluateDodGate(ctx, {}, { ...deps(), openEpic: async () => true });
    expect(gate.passed).toBe(false);
    expect(gate.misses).toEqual(['merged']);
    const merged = gate.rows.find(row => row.id === 'merged')!;
    expect(merged.observed).toContain(`${issueId} is an open epic`);
    expect(merged.observed).toContain('--accept-merged');
    // The epic check runs after row 4 fed the other rows, so they stay green.
    expect(gate.rows.filter(row => row.id !== 'merged').every(row => row.status === 'pass' || row.status === 'skip')).toBe(true);
  });

  it('lets an operator close an epic out with --accept-merged, but never the flywheel', async () => {
    const accepted = await evaluateDodGate(
      ctx,
      { acceptedRows: ['merged'], acceptedBy: 'operator' },
      { ...deps(), openEpic: async () => true },
    );
    expect(accepted).toMatchObject({ passed: true, accepted: ['merged'] });
    await expect(evaluateDodGate(
      ctx,
      { acceptedRows: ['merged'], acceptedBy: 'flywheel-orchestrator' },
      { ...deps(), openEpic: async () => true },
    )).rejects.toThrow('flywheel orchestrator cannot accept');
  });

  it('reads repo landing evidence once for a non-GitHub issue, and never for a GitHub issue (PAN-5209)', async () => {
    const forgeMergeSpy = vi.fn(async () => ({ repos: [] }));
    const review = async (_issueId: string, _settlement?: unknown, landing?: { forgeMerge?: () => Promise<unknown> }) => {
      await landing?.forgeMerge?.();
      return makeRow('review', 'skip');
    };
    const tests = async (_issueId: string, _settlement?: unknown, landing?: { forgeMerge?: () => Promise<unknown> }) => {
      await landing?.forgeMerge?.();
      return makeRow('tests', 'skip');
    };

    await evaluateDodGate(ctx, {}, { ...deps(), review, tests, forgeMerge: forgeMergeSpy });
    expect(forgeMergeSpy).toHaveBeenCalledTimes(1);

    forgeMergeSpy.mockClear();
    const githubCtx = { ...ctx, github: { owner: 'eltmon', repo: 'overdeck', number: 100 } };
    await evaluateDodGate(githubCtx, {}, { ...deps(), review, tests, forgeMerge: forgeMergeSpy });
    expect(forgeMergeSpy).not.toHaveBeenCalled();
  });

  it('evaluateDodGate reads forge landing once across rows 1, 2 and 5, through the real checkPostMergeRow wiring (PAN-5225)', async () => {
    const forgeMergeSpy = vi.fn(async () => ({ repos: [{ repoKey: 'fe', state: 'merged' as const, url: 'u', reason: '' }] }));
    const review = async (_issueId: string, _settlement?: unknown, landing?: { forgeMerge?: () => Promise<unknown> }) => {
      await landing?.forgeMerge?.();
      return makeRow('review', 'skip');
    };
    const tests = async (_issueId: string, _settlement?: unknown, landing?: { forgeMerge?: () => Promise<unknown> }) => {
      await landing?.forgeMerge?.();
      return makeRow('tests', 'skip');
    };
    // Real checkPostMergeRow, reached the same way defaultEvaluateDodGateDeps.postMerge
    // calls it — stubbed deps (3rd arg), the gate's own landing threaded through (4th arg).
    const postMerge = (
      postMergeCtx: Parameters<typeof checkPostMergeRow>[0],
      mergedRow: Parameters<typeof checkPostMergeRow>[1],
      landing: Parameters<typeof checkPostMergeRow>[3],
    ) => checkPostMergeRow(postMergeCtx, mergedRow, {
      readCanonicalState: async () => null,
      readMergedAt: () => undefined,
      listAgents: () => [],
      isAlive: async () => ({ alive: false, reason: 'no-session' }),
    }, landing);

    const nonGitHubCtx = { issueId, projectPath: '/repo/overdeck' };
    const gate = await evaluateDodGate(nonGitHubCtx, {}, { ...deps(), review, tests, postMerge, forgeMerge: forgeMergeSpy });
    expect(forgeMergeSpy).toHaveBeenCalledTimes(1);
    expect(gate.rows.find(row => row.id === 'post-merge')?.observed).toContain('forge merge complete');

    forgeMergeSpy.mockClear();
    const githubCtx = { ...nonGitHubCtx, github: { owner: 'eltmon', repo: 'overdeck', number: 100 } };
    await evaluateDodGate(githubCtx, {}, { ...deps(), review, tests, postMerge, forgeMerge: forgeMergeSpy });
    expect(forgeMergeSpy).not.toHaveBeenCalled();
  });

  it('computes landed and main-verify evidence before passing terminal settlement to verdict rows', async () => {
    const calls: string[] = [];
    const review = vi.fn(async (_issueId: string, settlement?: unknown) => {
      calls.push('review');
      expect(settlement).toEqual({ trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' });
      return makeRow('review', 'skip');
    });
    const gate = await evaluateDodGate(ctx, {}, {
      review,
      tests: async (_issueId: string, settlement?: unknown) => {
        expect(settlement).toEqual({ trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' });
        return makeRow('tests', 'skip');
      },
      verification: async (_issueId: string, settlement?: unknown) => {
        expect(settlement).toEqual({ trackerClosed: true, landedWork: true, mainVerifyStatus: 'pass' });
        return makeRow('verification', 'skip');
      },
      merged: async () => {
        calls.push('merged');
        return { ...makeRow('merged'), mergeCommit: 'abc123' };
      },
      postMerge: async () => makeRow('post-merge'),
      mainVerify: async () => {
        calls.push('main-verify');
        return makeRow('main-verify');
      },
      ship: async () => makeRow('ship', 'skip'),
      trackerClosed: async () => {
        calls.push('tracker-closed');
        return true;
      },
      openEpic: async () => false,
      deploy: async () => makeRow('deploy'),
      now: () => '2026-07-15T13:00:00Z',
    });

    expect(calls.slice(0, 3)).toEqual(['merged', 'main-verify', 'tracker-closed']);
    expect(review).toHaveBeenCalledTimes(1);
    expect(gate.rows.slice(0, 3).map(row => row.status)).toEqual(['skip', 'skip', 'skip']);
  });

  it('does not settle verdict rows from terminal shadow state while the tracker is open', async () => {
    vi.clearAllMocks();
    issueClosureMocks.isIssueClosed.mockResolvedValue(true);
    issueClosureMocks.isTrackerIssueClosed.mockResolvedValue(false);
    const settlements: unknown[] = [];
    const verdictRow = (id: 'review' | 'tests' | 'verification') =>
      async (_issueId: string, settlement?: unknown) => {
        settlements.push(settlement);
        return makeRow(id, 'miss');
      };

    const gate = await evaluateDodGate(ctx, {}, {
      review: verdictRow('review'),
      tests: verdictRow('tests'),
      verification: verdictRow('verification'),
      merged: async () => ({ ...makeRow('merged'), mergeCommit: 'abc123' }),
      postMerge: async () => makeRow('post-merge'),
      mainVerify: async () => makeRow('main-verify'),
      ship: async () => makeRow('ship', 'skip'),
      deploy: async () => makeRow('deploy'),
      openEpic: async () => false,
      now: () => '2026-07-15T13:00:00Z',
    });

    expect(issueClosureMocks.isTrackerIssueClosed).toHaveBeenCalledWith(issueId);
    expect(issueClosureMocks.isIssueClosed).not.toHaveBeenCalled();
    expect(settlements).toEqual(Array(3).fill({
      trackerClosed: false,
      landedWork: true,
      mainVerifyStatus: 'pass',
    }));
    expect(gate.misses).toEqual(['review', 'tests', 'verification']);
  });

  // PAN-3188: a landing with no resolvable merge commit must skip row 7 when
  // row 6 skips — the GitLab-backed landing class that wedged six MYN close-outs.
  it('passes main-verify status into deploy so a no-commit landing skips both rows', async () => {
    const deploySpy = vi.fn(async () => makeRow('deploy', 'skip'));
    const gate = await evaluateDodGate(ctx, {}, {
      review: async () => makeRow('review'),
      tests: async () => makeRow('tests'),
      verification: async () => makeRow('verification'),
      merged: async () => ({ ...makeRow('merged'), mergedAt: '2026-07-15T12:00:00Z' }),
      postMerge: async () => makeRow('post-merge'),
      mainVerify: async () => makeRow('main-verify', 'skip'),
      ship: async () => makeRow('ship', 'skip'),
      trackerClosed: async () => false,
      openEpic: async () => false,
      deploy: deploySpy,
      now: () => '2026-07-15T13:00:00Z',
    });
    expect(deploySpy).toHaveBeenCalledWith(ctx, expect.objectContaining({
      mergedRowStatus: 'pass',
      mainVerifyRowStatus: 'skip',
      mergeCommit: undefined,
    }));
    expect(gate.rows.map(row => [row.id, row.status])).toEqual([
      ['review', 'pass'], ['tests', 'pass'], ['verification', 'pass'], ['merged', 'pass'],
      ['post-merge', 'pass'], ['main-verify', 'skip'], ['ship', 'skip'], ['deploy', 'skip'],
    ]);
    expect(gate.passed).toBe(true);
  });

  it('blocks an unaccepted miss and records an accepted miss with who and when', async () => {
    const blocked = await evaluateDodGate(ctx, {}, deps('miss'));
    const accepted = await evaluateDodGate(ctx, { acceptedRows: ['deploy'], acceptedBy: 'operator' }, deps('miss'));
    expect(blocked).toMatchObject({ passed: false, misses: ['deploy'], accepted: [] });
    expect(accepted).toMatchObject({ passed: true, misses: ['deploy'], accepted: ['deploy'] });
    expect(accepted.rows.at(-1)?.acceptedBy).toEqual({
      flag: '--accept-deploy',
      by: 'operator',
      at: '2026-07-15T13:00:00Z',
    });
  });

  it('resolves post-merge when git verification passes for a contained branch without a merged PR', async () => {
    const nonPrCtx = {
      issueId: 'PAN-3702',
      projectPath: '/overdeck',
      github: { owner: 'eltmon', repo: 'overdeck', number: 3702 },
    };
    const merged = await checkMergedRow(nonPrCtx, {
      verifyMerged: async () => stepOk('close-out:verify-merged', ['Remote branch fully merged']),
      readPullRequest: async () => ({}),
      readBranchContainment: async () => ({
        mergedWorkRefs: ['overdeck:feature/pan-3702'],
        unmergedRefs: [],
        pointerRefs: [],
      }),
    });
    const gate = await evaluateDodGate(nonPrCtx, {}, {
      review: async () => makeRow('review', 'miss'),
      tests: async () => makeRow('tests', 'miss'),
      verification: async () => makeRow('verification', 'miss'),
      merged: async () => merged,
      postMerge: (postMergeCtx, mergedRow) => checkPostMergeRow(postMergeCtx, mergedRow, {
        readCanonicalState: async () => 'in_review',
        readMergedAt: () => undefined,
        listAgents: () => [],
        isAlive: async () => ({ alive: true, paneAlive: true }),
      }),
      mainVerify: async () => makeRow('main-verify', 'skip'),
      ship: async () => makeRow('ship', 'skip'),
      trackerClosed: async () => false,
      openEpic: async () => false,
      deploy: async () => makeRow('deploy', 'skip'),
      now: () => '2026-07-15T13:00:00Z',
    });

    expect(gate.misses).toEqual(['review', 'tests', 'verification']);
    expect(gate.rows.find(row => row.id === 'merged')).toMatchObject({
      status: 'pass',
      evidence: 'branch-containment',
    });
    expect(gate.rows.find(row => row.id === 'post-merge')).toMatchObject({ status: 'pass' });
  });

  it('resolves every row of a reviewed strike without an --accept-<row> override, and wants a review for an unreviewed one', async () => {
    // PAN-3180: rows 2, 3 and 5 resolve from the strike lens. PAN-8472: row 1 needs an approval,
    // also when the strike's own pull request has closed the issue.
    const strikeCtx = { issueId: 'PAN-3165', projectPath: '/repo/overdeck' };
    // The verification gate does not run on a strike.
    const evaluate = (strikeStatus: DodStatusRowDeps) => evaluateDodGate(strikeCtx, {}, {
      review: (rowIssueId, settlement, landing) => checkReviewRow(rowIssueId, strikeStatus, settlement, landing),
      tests: (rowIssueId, settlement, landing) => checkTestsRow(rowIssueId, strikeStatus, settlement, landing),
      verification: (rowIssueId, settlement, landing) => checkVerificationRow(rowIssueId, strikeStatus, settlement, landing),
      merged: async () => ({ ...makeRow('merged'), mergeCommit: 'strike123', containedStrikeHead: 'strike123' }),
      postMerge: (postMergeCtx, mergedRow) => checkPostMergeRow(postMergeCtx, mergedRow, {
        readCanonicalState: async () => 'in_review',
        readMergedAt: () => undefined,
        listAgents: () => [],
        isAlive: async () => ({ alive: true, paneAlive: true }),
      }),
      mainVerify: async () => makeRow('main-verify'),
      ship: async () => makeRow('ship', 'skip'),
      trackerClosed: async () => true,
      openEpic: async () => false,
      deploy: async () => makeRow('deploy'),
      now: () => '2026-07-26T23:00:00Z',
    });

    const strikeStatus = (pullRequest: IssuePullRequestData): DodStatusRowDeps => ({ readPullRequest: () => pullRequest, readVerification: () => null });
    const gate = await evaluate(strikeStatus(pr()));

    expect(gate).toMatchObject({ passed: true, misses: [], accepted: [] });
    // Row 8 is appended by the close-out workflow once teardown succeeds; the gate
    // itself owns rows 1–7.
    expect(gate.rows).toHaveLength(DOD_ROWS.length - 1);
    expect(gate.rows.filter(row => row.status === 'skip').map(row => row.id)).toEqual(['verification', 'post-merge', 'ship']);

    const unreviewed = await evaluate(strikeStatus(pr({ reviewDecision: null } as Partial<IssuePullRequestData>)));

    expect(unreviewed).toMatchObject({ passed: false, misses: ['review'] });
    expect(unreviewed.rows.find(row => row.id === 'review')?.observed).toContain('was merged without an approving review');
  });

  it('rejects Definition-of-Done overrides issued by the autonomous flywheel', async () => {
    await expect(evaluateDodGate(ctx, {
      acceptedRows: ['review', 'tests', 'verification'],
      acceptedBy: 'flywheel-orchestrator',
    }, deps('miss'))).rejects.toThrow('flywheel orchestrator cannot accept');
  });

  it('rejects unknown and non-overridable acceptance rows', async () => {
    await expect(evaluateDodGate(ctx, { acceptedRows: ['teardown'] }, deps())).rejects.toThrow(TypeError);
    await expect(evaluateDodGate(ctx, { acceptedRows: ['unknown' as DodRowId] }, deps())).rejects.toThrow(TypeError);
  });
});
