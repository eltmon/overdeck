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
 * waives the review of Overdeck's own work. Overdeck may still have judged a
 * gathered ticket (`pan review request`): its newest review verdict asking for
 * changes, or a failed verification, misses the rows, and a passed one is named.
 *
 * The pipeline journal is never read: an agent can write it.
 */
import { verifyEveryMemberPr } from '../cloister/merge-completeness.js';
import { listReviewRunRecords } from '../cloister/review-run-records.js';
import { readVerificationArtifact } from '../cloister/verification-artifact.js';
import { runGh } from '../github-quota/run-gh.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import type { CommitCheckRuns } from '../overdeck/pull-requests.js';
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { dodRowResult, type DodRowResult } from './dod.js';
import type { LifecycleContext } from './types.js';

export interface GatheredLanding {
  /** Every member PR is merged and Overdeck recorded no verdict against the ticket. */
  merged: boolean;
  observed: string;
  /** The branch the home PR targets; row 6 looks there for any CI. */
  targetBranch: string;
}

/** What Overdeck itself concluded about the ticket: a refusal, else the words for what it ran. */
function overdeckJudgment(issueId: string): { refusal: string } | { ran: string } {
  const review = listReviewRunRecords(issueId).filter((record) => record.kind === 'verdict').at(-1)?.verdict;
  if (review === 'CHANGES_REQUESTED') return { refusal: 'the newest Overdeck review requested changes' };
  const workspace = getIssueWorkspacePath(issueId);
  const verification = workspace ? readVerificationArtifact(workspace)?.outcome : undefined;
  if (verification === 'failed') return { refusal: 'the Overdeck verification failed' };
  const passed = [...(review === 'APPROVED' ? ['its review'] : []), ...(verification === 'passed' ? ['its verification'] : [])];
  return { ran: passed.length > 0 ? `Overdeck ran only ${passed.join(' and ')}, which passed` : 'Overdeck ran no review or tests' };
}

/** The landing of a gathered ticket, or null when the ordinary rows apply. Never throws: a failed read is not merged. */
export async function readGatheredLanding(issueId: string): Promise<GatheredLanding | null> {
  let targetBranch = 'main';
  try {
    const members = readIssueMembersSync(issueId)?.members ?? [];
    if (members.length < 2 || !members.every((member) => member.adopted)) return null;
    targetBranch = members[0]!.targetBranch;
    const proof = await verifyEveryMemberPr(issueId);
    if (!proof.merged) return { merged: false, targetBranch, observed: proof.reason };
    const judgment = overdeckJudgment(issueId);
    if ('refusal' in judgment) return { merged: false, targetBranch, observed: judgment.refusal };
    return { merged: true, targetBranch, observed: `merged by your team; ${judgment.ran} (${proof.landed} of ${proof.required} member PRs merged on their forges)` };
  } catch (error) {
    return { merged: false, targetBranch, observed: `cannot tell whether every member PR is merged: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function gatheredRow(id: 'review' | 'tests' | 'verification', landing: GatheredLanding): DodRowResult {
  return dodRowResult(id, landing.merged ? 'skip' : 'miss', landing.observed);
}

/** Commit statuses on `refs` plus GitHub Actions runs the repository ever had: the CI that check runs do not show. */
async function readOtherCi(ctx: LifecycleContext, refs: readonly string[]): Promise<number> {
  const repo = `repos/${ctx.github!.owner}/${ctx.github!.repo}`;
  const paths = [`${repo}/actions/runs?per_page=1`, ...refs.map((ref) => `${repo}/commits/${encodeURIComponent(ref)}/status`)];
  const counts = await Promise.all(paths.map(async (path) => {
    const { stdout } = await runGh(['api', path], { caller: 'lifecycle', timeout: 15000 });
    const total = (JSON.parse(stdout) as { total_count?: unknown }).total_count;
    if (typeof total !== 'number') throw new Error(`${path} gave no total_count`);
    return total;
  }));
  return counts.reduce((sum, count) => sum + count, 0);
}

/**
 * Row 6 of a gathered ticket whose home repository has no CI. Such a merge can
 * never be verified on main, so the ticket would wait forever. The row is
 * skipped only when no check is required, neither the merge commit nor the
 * target branch carries a check run or a commit status, and the repository
 * never had a GitHub Actions run. Any of those, or a failed read, keeps the
 * ordinary miss.
 */
export async function settleGatheredMainVerify(
  ctx: LifecycleContext,
  mergeCommit: string | undefined,
  gathered: GatheredLanding | null | undefined,
  row: DodRowResult,
  deps: {
    readRequiredChecks?: (ctx: LifecycleContext) => Promise<string[]>;
    readCheckRuns: (ctx: LifecycleContext, ref: string) => Promise<CommitCheckRuns>;
    readOtherCi?: (ctx: LifecycleContext, refs: readonly string[]) => Promise<number>;
  },
): Promise<DodRowResult> {
  if (row.status !== 'miss' || !gathered?.merged || !mergeCommit || !deps.readRequiredChecks) return row;
  try {
    if ((await deps.readRequiredChecks(ctx)).length > 0) return row;
    const refs = [mergeCommit, gathered.targetBranch];
    for (const ref of refs) {
      if ((await deps.readCheckRuns(ctx, ref)).total > 0) return row;
    }
    if (await (deps.readOtherCi ?? readOtherCi)(ctx, refs) > 0) return row;
  } catch {
    return row;
  }
  return dodRowResult('main-verify', 'skip', `no CI found in the home repository (no Actions run ever, no check or status on merge ${mergeCommit.slice(0, 12)} or on ${gathered.targetBranch}), so nothing was verified on main`);
}
