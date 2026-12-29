/**
 * PAN-8021: the two server records a review request of a stays-local issue
 * leaves (`local-pipeline-records.ts`): that it was accepted, and the commit its
 * verification passed for.
 *
 * Verification itself says "passed" about a workspace, not about a commit, and
 * its other traces are in the workspace, where the work agent can write them. So
 * the server reads the commit before and after the run.
 */
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { appendLocalPipelineRecord } from './local-pipeline-records.js';
import type { VerificationRunnerOutcome } from './verification-types.js';

/** A run that passed while the branch moved proves nothing, so the new commit gets its own run, this often. */
const MAX_RUNS = 3;

function targetBranchOf(issueId: string): string {
  const target = resolveProjectReposForIssue(issueId)?.[0]?.targetBranch;
  if (!target) throw new Error(`No project is configured for ${issueId}`);
  return target;
}

async function commitOf(issueId: string, workspacePath: string): Promise<string> {
  const head = await snapshotWorkspaceHeads(issueId, workspacePath);
  if (!head) throw new Error(`The commit of ${workspacePath} could not be read`);
  return head;
}

/** Record that a review of the workspace's present commit was accepted. */
export async function recordLocalReviewRequest(issueId: string, workspacePath: string): Promise<void> {
  appendLocalPipelineRecord({ issueId, kind: 'requested', head: await commitOf(issueId, workspacePath), targetBranch: targetBranchOf(issueId) });
}

/** Run `verify`, and record the commit it passed for when the branch stood still meanwhile. */
export async function verifyStaysLocal(
  issueId: string,
  workspacePath: string,
  verify: () => Promise<VerificationRunnerOutcome>,
): Promise<VerificationRunnerOutcome> {
  for (let run = 1; ; run += 1) {
    const before = await commitOf(issueId, workspacePath);
    const outcome = await verify();
    if (outcome.outcome !== 'passed') return outcome;
    const after = await commitOf(issueId, workspacePath);
    if (after === before) {
      appendLocalPipelineRecord({ issueId, kind: 'verified', head: after, targetBranch: targetBranchOf(issueId) });
      return outcome;
    }
    console.log(`[request-review] ${issueId}: the branch moved from ${before.slice(0, 8)} to ${after.slice(0, 8)} during verification`);
    if (run === MAX_RUNS) return { outcome: 'deferred', reason: `the branch moved during each of ${MAX_RUNS} verification runs; run pan done ${issueId} when it stands still` };
  }
}
