/**
 * What a review request for a merged issue is told (PAN-5868).
 *
 * The pipeline reviews one branch per issue at a time: the recorded one
 * (PAN-7222), else `feature/<issue>`. Once that
 * branch's PR merged, a request is refused unless the same branch carries an
 * open follow-up PR (PAN-5851, `shouldSkipDispatchAsMerged`). A follow-up on
 * any other branch is still refused, but the refusal names that PR and the
 * steps that get it reviewed; "reopen the issue" would not help there.
 *
 * The lookup only chooses the refusal's text. It never makes a merged issue
 * reviewable, and a listing that cannot be read is reported, never taken as
 * "no follow-up". A PR belongs to the issue when its branch name carries the
 * issue id: the branch is the only issue binding Overdeck keeps (PAN-3917), so
 * a PR that mentions the id only in its title is not matched.
 */
import { readRepoMergeRequests } from '../overdeck/gitlab-mr-listing.js';
import { type readOpenRepoPullRequests, readOpenRepoPullRequestsNow } from '../overdeck/pr-listing.js';
import { listProjectPullRequests, type ProjectPrListingDeps, type ProjectPrRow } from '../overdeck/project-pr-listing.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { reviewBranchFor } from '../workspace-manager/issue-members.js';
import { shouldSkipDispatchAsMerged } from './merge-verification.js';

export type MergedReviewRefusal =
  | { kind: 'already-merged'; message: string }
  | { kind: 'follow-up-unreadable'; error: string };

export interface MergedReviewRefusalDeps {
  mergedGuard?: typeof shouldSkipDispatchAsMerged;
  reviewBranch?: (issueId: string) => string;
  resolveProject?: (issueId: string) => { projectPath: string } | null;
  listOpen?: (projectPath: string, listing: ProjectPrListingDeps) => Promise<ProjectPrRow[]>;
  readOpenPullRequests?: typeof readOpenRepoPullRequests;
  readMergeRequests?: (repoPath: string) => ReturnType<typeof readRepoMergeRequests>;
}

/** `listProjectPullRequests` skips a repo whose read answered null; here that must be a failure. */
function orThrow<T>(read: (repoPath: string) => Promise<readonly T[] | null>) {
  return async (repoPath: string): Promise<readonly T[]> => {
    const rows = await read(repoPath);
    if (rows === null) throw new Error(`the open pull request listing of ${repoPath} failed`);
    return rows;
  };
}

/** `feature/pan-5698-followup` carries PAN-5698; `feature/pan-56981` and `feature/japan-5698` do not. */
function branchCarriesIssue(branch: string, issueId: string): boolean {
  return new RegExp(`(?<![a-z0-9])${issueId}(?![a-z0-9])`, 'i').test(branch);
}

/** The issue's pipeline branch in the PR's own repo: a polyrepo member may use another prefix. */
function issueBranchIn(row: ProjectPrRow, issueId: string): string {
  return `${row.repo.branchPrefix}${issueId.toLowerCase()}`;
}

/** A branch name is the PR author's text, so only a plain one goes into a command someone will run. */
const PLAIN_BRANCH = /^\w[\w./-]*$/;

function otherBranchMessage(issueId: string, row: ProjectPrRow, prBranch: string, projectPath: string): string {
  const branch = issueBranchIn(row, issueId);
  const pr = row.repo.forge === 'gitlab' ? `MR !${row.pr.number}` : `PR #${row.pr.number}`;
  // PAN-7222: a single repository's follow-up is reviewed on its own branch, in the worktree that holds it.
  if (row.repo.repoPath === projectPath) {
    return `${issueId} is already merged, and its open ${pr} (${row.pr.url}) is on ${prBranch}. `
      + `To get it reviewed, run \`pan review request ${issueId} --workspace <the worktree on that branch>\`.`;
  }
  const workspace = `workspaces/feature-${issueId.toLowerCase()}`;
  // A polyrepo workspace root is a wrapper with no remote; the branch lives in the member repo's directory.
  const checkout = `${workspace}/${row.repo.repoKey}`;
  const merge = PLAIN_BRANCH.test(prBranch)
    ? `run \`git fetch origin && git merge origin/${prBranch}\``
    : `merge the commits of ${pr}`;
  return `${issueId} is already merged, and its open ${pr} (${row.pr.url}) is on ${prBranch}. Overdeck reviews a follow-up only on ${branch}. `
    + `To get it reviewed: (1) in the issue's workspace, ${checkout} (run \`pan workspace create ${issueId}\` if it is gone), `
    + `${merge}, then \`git push origin ${branch}\`; `
    + `(2) open a new one from ${branch} and close ${pr}; (3) run \`pan review request ${issueId}\`.`;
}

/** The refusal for a merged issue, or null when its own branch carries an open follow-up PR to review. */
export async function refuseMergedReview(
  issueId: string,
  deps: MergedReviewRefusalDeps = {},
): Promise<MergedReviewRefusal | null> {
  const id = issueId.toUpperCase();
  // PAN-8021: no follow-up pull request can exist. New commits on its branch end the merged state by themselves.
  if (issueStaysLocal(id)) return { kind: 'already-merged', message: `${id} is already merged, and its branch has no new commit.` };
  const unreadable = (reason: string): MergedReviewRefusal => ({
    kind: 'follow-up-unreadable',
    error: `${id} is already merged, and Overdeck could not check whether it has an open follow-up PR: ${reason}`,
  });

  const verdict = await (deps.mergedGuard ?? shouldSkipDispatchAsMerged)(id);
  if (verdict.followUpPr !== undefined) return null;
  // PAN-7222: the review reads a recorded follow-up branch, and that one is not merged.
  if (!verdict.skip && !verdict.unreadable && (deps.reviewBranch ?? reviewBranchFor)(id) !== `feature/${id.toLowerCase()}`) return null;
  if (verdict.unreadable) return unreadable(verdict.reason);

  const project = (deps.resolveProject ?? resolveProjectFromIssueSync)(id);
  let rows: ProjectPrRow[] = [];
  try {
    if (project) {
      rows = await (deps.listOpen ?? ((path, listing) => listProjectPullRequests(path, 'open', listing)))(project.projectPath, {
        // Not the known listing: a follow-up opened a moment ago must not read as "no follow-up".
        readOpenPullRequests: orThrow(deps.readOpenPullRequests ?? readOpenRepoPullRequestsNow),
        readMergeRequests: orThrow(deps.readMergeRequests ?? ((path) => readRepoMergeRequests(path))),
      });
    }
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  }

  const followUp = rows
    .filter((row) => row.branch && row.branch.toLowerCase() !== issueBranchIn(row, id).toLowerCase() && branchCarriesIssue(row.branch, id))
    .sort((a, b) => b.pr.number - a.pr.number)[0];
  return {
    kind: 'already-merged',
    message: project && followUp?.branch
      ? otherBranchMessage(id, followUp, followUp.branch, project.projectPath)
      : `${id} is already merged. Reopen the issue first.`,
  };
}
