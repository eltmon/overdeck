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
 * changes (the agent is still changing code). A record that cannot be read,
 * or a legacy-approval import that has not finished (its errors are
 * swallowed, so its done marker is the only evidence), counts as reviewed. Single-repo issues record no reviewed heads (their
 * verdicts are on the PR), so their pre-sync commit is unchanged.
 */
import { nestedRepositoryExcludes } from '../git/nested-repositories.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { isKeyedRoot } from '../workspace-root-layout.js';
import { ensureLegacyReviewImport } from './review-records-legacy-import.js';
import { legacyReviewImportDone, listReviewRunRecords, newestDispatch, newestVerdictFor } from './review-run-records.js';
import { runSyncGitCommand } from './sync-main-git.js';

const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * PAN-6747: the shell-quoted pathspec of what the pre-sync commit may take: everything but nested
 * repositories. `git add -A` enters one whatever the submodule settings say, and runs its filters.
 * So a moved submodule pointer is never picked up, nor an untracked nested repository.
 */
export async function preSyncPathspec(repoDir: string, signal?: AbortSignal, gitEnv?: NodeJS.ProcessEnv): Promise<string> {
  const excludes = await nestedRepositoryExcludes(repoDir, async (args) => (await runSyncGitCommand(`git ${args.join(' ')}`, {
    cwd: repoDir, timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BUFFER, signal, env: gitEnv,
  })).stdout);
  return ['.', ...excludes].map((spec) => `'${spec.replace(/'/g, `'"'"'`)}'`).join(' ');
}

/**
 * The workspace's polyrepo sub-repo (or PAN-6944 registered member) directories whose pre-sync commit may take
 * only review-free bookkeeping. Member merges, like wrapper merges, are held to the reviewed heads.
 */
export async function reviewedRepoDirs(issueId: string, workspacePath: string): Promise<Set<string>> {
  let polyrepoDirs: string[];
  try {
    polyrepoDirs = resolveWorkspaceRepoRoots(issueId, workspacePath).filter(isKeyedRoot).map(root => root.dir);
  } catch {
    return new Set(); // the sync resolves the same roots and fails on its own
  }
  if (polyrepoDirs.length === 0) return new Set();
  try {
    await ensureLegacyReviewImport();
    if (!legacyReviewImportDone()) throw new Error('the import of pre-PAN-5786 review approvals has not finished');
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
