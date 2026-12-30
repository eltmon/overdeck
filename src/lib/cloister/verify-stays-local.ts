/**
 * PAN-8021: the two server records a review request of a stays-local issue
 * leaves (`local-pipeline-records.ts`): that it was accepted, and the commit its
 * verification passed for.
 *
 * Verification itself says "passed" about a workspace, not about a commit, and
 * its other traces are in the workspace, where the work agent can write them. So
 * the server compares the commit that the run started on, which the supervisor
 * keeps, with the commit after it. That also holds for a pass the supervisor
 * did not start for this request: a joined run, or an earlier result.
 */
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { appendLocalPipelineRecord } from './local-pipeline-records.js';
import type { VerificationRunnerOutcome } from './verification-types.js';
import { clearVerificationDispatchOwed, readVerificationWorkerState } from './verification-worker-supervisor.js';

/** A run that passed while the branch moved proves nothing for the new commit, which gets its own run, this often. */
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

/** Run `verify`, and record the commit it passed for when the run started on it and the branch still stands there. */
export async function verifyStaysLocal(
  issueId: string,
  workspacePath: string,
  verify: () => Promise<VerificationRunnerOutcome>,
): Promise<VerificationRunnerOutcome> {
  for (let run = 1; ; run += 1) {
    const outcome = await verify();
    if (outcome.outcome !== 'passed') return outcome;
    const startedOn = readVerificationWorkerState(issueId)?.headAnchor;
    const after = await commitOf(issueId, workspacePath);
    if (after === startedOn) {
      appendLocalPipelineRecord({ issueId, kind: 'verified', head: after, targetBranch: targetBranchOf(issueId) });
      return outcome;
    }
    console.log(`[request-review] ${issueId}: verification ran on ${startedOn?.slice(0, 8) ?? 'an unknown commit'}, and the branch is at ${after.slice(0, 8)}`);
    clearVerificationDispatchOwed(issueId); // Else the supervisor answers the next request with this pass.
    if (run === MAX_RUNS) return { outcome: 'deferred', reason: `none of ${MAX_RUNS} verification runs was about the commit the branch is at now; run pan done ${issueId} when the branch stands still` };
  }
}
