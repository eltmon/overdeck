/**
 * PAN-5814: the `pan sync-main` pre-sync commit in a reviewed workspace.
 *
 * The polyrepo merge door merges a repo only at the head its newest review
 * approval recorded, plus bookkeeping-only commits and clean merges of the
 * target (`doorMergeChainRefusal`). A pre-sync commit that took code would
 * silently turn a reviewed workspace into one that needs a new review. So in
 * a repo with a recorded reviewed head, the pre-sync writer commits only
 * bookkeeping (`.pan/**`, `.overdeck/memory/**`) and refuses any other
 * uncommitted change, which the agent then commits or discards itself.
 *
 * Single-repo issues record no reviewed heads (their verdicts are on the PR),
 * so their pre-sync commit is unchanged.
 */
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { isBookkeepingPath } from './bookkeeping-paths.js';
import { reviewedHeadsForMerge } from './reviewed-heads-record.js';

/**
 * The repo directories of an issue's workspace that its newest review
 * approval recorded a reviewed head for. Empty when there is no such approval
 * or the record cannot be read: the pre-sync commit then behaves as before,
 * and the merge door still refuses any code it took.
 */
export async function reviewedRepoDirs(issueId: string, workspacePath: string): Promise<Set<string>> {
  try {
    const reviewed = await reviewedHeadsForMerge(issueId);
    if ('refusal' in reviewed) return new Set();
    return new Set(resolveWorkspaceRepoRoots(issueId, workspacePath)
      .filter(root => reviewed.heads[root.repoKey])
      .map(root => root.dir));
  } catch (error) {
    console.warn(`[sync-main] Could not read the reviewed heads of ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    return new Set();
  }
}

/**
 * The uncommitted paths a pre-sync commit would take that are not
 * bookkeeping. `statusZ` is `git status --porcelain -z --no-renames
 * --untracked-files=all` output; with no rename detection, a code file moved
 * under `.pan/` still names its code path. Paths `excluded` names stay
 * uncommitted anyway, so they do not count.
 */
export function nonBookkeepingChanges(statusZ: string, excluded: (path: string) => boolean): string[] {
  return statusZ.split('\0')
    .filter(entry => entry.length > 3)
    .map(entry => entry.slice(3))
    .filter(path => !excluded(path) && !isBookkeepingPath(path));
}
