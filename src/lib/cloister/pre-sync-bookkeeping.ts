/**
 * PAN-5814: the `pan sync-main` pre-sync commit in a reviewed workspace.
 *
 * The polyrepo merge door merges a repo only at the head its newest review
 * approval recorded, plus review-free bookkeeping commits and clean merges of
 * the target (`doorMergeChainRefusal`). A pre-sync commit that took anything
 * else would silently turn a reviewed workspace into one that needs a new
 * review. So in a reviewed polyrepo repo, the pre-sync writer stages as
 * usual, then checks what is staged (`pathsNeedingReview`, every submodule
 * shown) and, if anything needs a review, unstages it all and refuses. The
 * agent then commits or discards those changes itself.
 *
 * "Reviewed" fails closed: a polyrepo workspace counts as reviewed unless the
 * server's record shows it was never reviewed, or its newest review asked for
 * changes (the agent is still changing code). A record that cannot be read
 * counts as reviewed. Single-repo issues record no reviewed heads (their
 * verdicts are on the PR), so their pre-sync commit is unchanged.
 */
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { ensureLegacyReviewImport } from './review-records-legacy-import.js';
import { listReviewRunRecords, newestDispatch, newestVerdictFor } from './review-run-records.js';

/** The workspace's polyrepo member repo directories whose pre-sync commit may take only review-free bookkeeping. */
export async function reviewedRepoDirs(issueId: string, workspacePath: string): Promise<Set<string>> {
  let polyrepoDirs: string[];
  try {
    polyrepoDirs = resolveWorkspaceRepoRoots(issueId, workspacePath).filter(root => root.isPolyrepo).map(root => root.dir);
  } catch {
    return new Set(); // the sync resolves the same roots and fails on its own
  }
  if (polyrepoDirs.length === 0) return new Set();
  try {
    await ensureLegacyReviewImport();
    const records = listReviewRunRecords(issueId);
    const dispatch = newestDispatch(records);
    if (!dispatch) return new Set();
    const verdict = newestVerdictFor(records, dispatch.record.runId, dispatch.index);
    if (verdict?.verdict === 'CHANGES_REQUESTED') return new Set();
    return new Set(polyrepoDirs);
  } catch (error) {
    console.warn(`[sync-main] Could not read the review record of ${issueId}, so its pre-sync commit takes only bookkeeping: ${error instanceof Error ? error.message : String(error)}`);
    return new Set(polyrepoDirs);
  }
}
