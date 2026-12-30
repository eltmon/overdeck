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
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { codeRepositoryFor } from './code-repository.js';
import { dodRowResult, type DodRowResult } from './dod.js';
import type { LifecycleContext } from './types.js';

export interface GatheredLanding {
  /** Every member PR is merged and Overdeck recorded no verdict against the ticket. */
  merged: boolean;
  observed: string;
  /** The branch the home PR targets; row 6 looks there for any CI. */
  targetBranch: string;
  /** The head commit of the merged home PR. */
  homeHead?: string;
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
    const homeHead = proof.repos.find((repo) => repo.repoKey === members[0]!.key)?.mergedHeadSha;
    return { merged: true, targetBranch, ...(homeHead ? { homeHead } : {}), observed: `merged by your team; ${judgment.ran} (${proof.landed} of ${proof.required} member PRs merged on their forges)` };
  } catch (error) {
    return { merged: false, targetBranch, observed: `cannot tell whether every member PR is merged: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function gatheredRow(id: 'review' | 'tests' | 'verification', landing: GatheredLanding): DodRowResult {
  return dodRowResult(id, landing.merged ? 'skip' : 'miss', landing.observed);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  const { stdout } = await runGh(['api', path], { caller: 'lifecycle', timeout: 15000 });
  return JSON.parse(stdout) as Record<string, unknown>;
}

/** GitHub's own words for "no required checks here". Any other failure is an unread answer. */
const NO_REQUIRED_CHECKS = /Branch not protected|Required status checks not enabled|Upgrade to GitHub/;

async function requiresChecks(repo: string, branch: string): Promise<boolean> {
  try {
    const { contexts } = await readJson(`${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`);
    if (!Array.isArray(contexts)) throw new Error('branch protection gave no contexts');
    return contexts.length > 0;
  } catch (error) {
    const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown };
    if (NO_REQUIRED_CHECKS.test(`${String(stderr ?? '')} ${String(message ?? '')}`)) return false;
    throw error;
  }
}

/**
 * Whether the home repository shows any CI: a required check, a GitHub Actions
 * run on any commit, or a check run or commit status on one of `refs`. Throws
 * when GitHub fails to answer any of these, so an unread answer is never "no CI".
 */
async function homeHasCi(ctx: LifecycleContext, targetBranch: string, refs: readonly string[]): Promise<boolean> {
  const code = codeRepositoryFor(ctx);
  if (!code) throw new Error('the repository of its pull requests is not known');
  const repo = `repos/${code.owner}/${code.repo}`;
  const count = async (path: string): Promise<number> => {
    const { total_count: total } = await readJson(path);
    if (typeof total !== 'number') throw new Error(`${path} gave no total_count`);
    return total;
  };
  const [required, ...counts] = await Promise.all([
    requiresChecks(repo, targetBranch),
    count(`${repo}/actions/runs?per_page=1`),
    ...refs.flatMap((ref) => ['check-runs', 'status'].map((kind) => count(`${repo}/commits/${encodeURIComponent(ref)}/${kind}`))),
  ]);
  return required || counts.some((total) => total > 0);
}

/**
 * Row 6 of a gathered ticket whose home repository has no CI. Such a merge can
 * never be verified on main, so the ticket would wait forever. The row is
 * skipped only when the project names no required check and {@link homeHasCi}
 * finds none, looking at the merge commit, the home PR's head and the target
 * branch. CI on any other commit, or a failed read, keeps the ordinary miss.
 */
export async function settleGatheredMainVerify(
  ctx: LifecycleContext,
  mergeCommit: string | undefined,
  gathered: GatheredLanding | null | undefined,
  row: DodRowResult,
  deps: { readRequiredChecks?: (ctx: LifecycleContext) => Promise<string[]> },
): Promise<DodRowResult> {
  if (row.status !== 'miss' || !ctx.github || !gathered?.merged || !gathered.homeHead || !mergeCommit || !deps.readRequiredChecks) return row;
  try {
    if ((await deps.readRequiredChecks(ctx)).length > 0) return row;
    if (await homeHasCi(ctx, gathered.targetBranch, [mergeCommit, gathered.homeHead, gathered.targetBranch])) return row;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { ...row, observed: `${row.observed}; cannot tell whether the home repository has CI: ${reason}` };
  }
  return dodRowResult('main-verify', 'skip', `the home repository has no CI (no Actions run ever, no check or status on merge ${mergeCommit.slice(0, 12)}, its PR or ${gathered.targetBranch}), so nothing was verified on main`);
}
