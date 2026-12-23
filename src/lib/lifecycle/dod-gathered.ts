/**
 * PAN-7123: the Definition-of-Done rows of a ticket gathered from existing PRs
 * (PAN-6983, PAN-6979). Overdeck ran no review, tests or verification on those
 * PRs, so rows 1-3 can never pass the ordinary way. They settle on one fact
 * instead: every member's own PR is merged on its forge (`verifyEveryMemberPr`,
 * the proof row 4 uses). A settled row is `skip`, never `pass`, and says that
 * Overdeck ran nothing. An open, closed-unmerged or unreadable member misses
 * all three rows, and so does an unreadable membership record.
 *
 * Only a ticket whose EVERY member was adopted is gathered. One member that
 * Overdeck built keeps the ordinary rows, so adopting a PR into an issue never
 * waives the review of Overdeck's own work. A ticket Overdeck did judge (a
 * recorded review verdict, or a finished verification run) keeps the ordinary
 * rows too: its verdict counts, and "ran no review" would be false.
 *
 * The pipeline journal is never read: an agent can write it.
 */
import { verifyEveryMemberPr } from '../cloister/merge-completeness.js';
import { listReviewRunRecords } from '../cloister/review-run-records.js';
import { readVerificationArtifact } from '../cloister/verification-artifact.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import type { CommitCheckRuns } from '../overdeck/pull-requests.js';
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { dodRowResult, type DodRowResult } from './dod.js';
import type { LifecycleContext } from './types.js';

export interface GatheredLanding {
  merged: boolean;
  observed: string;
  /** The branch the home PR targets; row 6 looks there for any CI. */
  targetBranch: string;
}

function overdeckJudged(issueId: string): boolean {
  if (listReviewRunRecords(issueId).some((record) => record.kind === 'verdict')) return true;
  const workspace = getIssueWorkspacePath(issueId);
  const outcome = workspace ? readVerificationArtifact(workspace)?.outcome : undefined;
  return outcome === 'passed' || outcome === 'failed';
}

/** The landing of a gathered ticket, or null when the ordinary rows apply. Never throws: a failed read is not merged. */
export async function readGatheredLanding(issueId: string): Promise<GatheredLanding | null> {
  let targetBranch = 'main';
  try {
    const members = readIssueMembersSync(issueId)?.members ?? [];
    if (members.length < 2 || !members.every((member) => member.adopted)) return null;
    targetBranch = members[0]!.targetBranch;
    if (overdeckJudged(issueId)) return null;
    const proof = await verifyEveryMemberPr(issueId);
    return {
      merged: proof.merged,
      targetBranch,
      observed: proof.merged
        ? `merged by your team; Overdeck ran no review or tests (${proof.landed} of ${proof.required} member PRs merged on their forges)`
        : proof.reason,
    };
  } catch (error) {
    return { merged: false, targetBranch, observed: `cannot tell whether every member PR is merged: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function gatheredRow(id: 'review' | 'tests' | 'verification', landing: GatheredLanding): DodRowResult {
  return dodRowResult(id, landing.merged ? 'skip' : 'miss', landing.observed);
}

/**
 * Row 6 of a gathered ticket whose home repository has no CI. Such a merge can
 * never be verified on main, so the ticket would wait forever. The row is
 * skipped only when no check is required and neither the merge commit nor the
 * target branch carries a check run. Any check run, a required check or a
 * failed read keeps the ordinary miss.
 */
export async function settleGatheredMainVerify(
  ctx: LifecycleContext,
  mergeCommit: string | undefined,
  gathered: GatheredLanding | null | undefined,
  row: DodRowResult,
  deps: {
    readRequiredChecks?: (ctx: LifecycleContext) => Promise<string[]>;
    readCheckRuns: (ctx: LifecycleContext, ref: string) => Promise<CommitCheckRuns>;
  },
): Promise<DodRowResult> {
  if (row.status !== 'miss' || !gathered?.merged || !mergeCommit || !deps.readRequiredChecks) return row;
  try {
    if ((await deps.readRequiredChecks(ctx)).length > 0) return row;
    for (const ref of [mergeCommit, gathered.targetBranch]) {
      if ((await deps.readCheckRuns(ctx, ref)).total > 0) return row;
    }
  } catch {
    return row;
  }
  return dodRowResult('main-verify', 'skip', `the home repository has no CI: no check run on merge ${mergeCommit.slice(0, 12)} or on ${gathered.targetBranch}, so nothing was verified on main`);
}
