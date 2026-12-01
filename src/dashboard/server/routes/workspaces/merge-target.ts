/**
 * PAN-5773: the one commit a merge verifies, stamps and lands.
 *
 * `triggerMerge` checks CI on a commit, runs local verification in the
 * workspace, stamps `overdeck/review` and `overdeck/test` success statuses on a
 * commit, and squash-merges a commit. All four must be the same SHA, or
 * Overdeck writes success statuses on code it never verified and branch
 * protection accepts them. These helpers name that SHA and refuse when the
 * workspace or the PR head is somewhere else. They only compare; the caller
 * reads git and the forge.
 */

/** True when two non-empty SHAs (full or abbreviated) name the same commit. An empty SHA matches nothing. */
export function sameKnownCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a?.trim().toLowerCase();
  const y = b?.trim().toLowerCase();
  if (!x || !y) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * What the operator does about a workspace that is not at the PR head. A
 * workspace ahead of it (for example after `pan sync-main`, which never
 * pushes) holds commits nobody reviewed, so pushing them needs a new review.
 */
export const WORKSPACE_REMEDY = 'The workspace is ahead of or behind the PR head; push the workspace (it needs a new review) or reset it to the PR head, then retry';

function short(sha: string | null | undefined): string {
  return sha?.trim() ? sha.trim().slice(0, 12) : 'unknown';
}

/**
 * The merge's target SHA, or the reason it has none.
 *
 * An automatic merge's target is the commit the server verified for the
 * approved head (`expectedHead`: the approved head itself, or the server's own
 * rebase of it), as before. A manual merge's target is the workspace HEAD,
 * because local verification runs in the workspace. `expectedHead` is the head
 * the rebase step left on the PR (on the clean-direct path, the PR head itself),
 * and a workspace that is not at it refuses: verifying it would check code that
 * does not merge.
 */
export function resolveMergeTarget(
  automatic: boolean,
  expectedHead: string | null | undefined,
  workspaceHead: string | null | undefined,
): { sha: string } | { refusal: string } {
  if (automatic) {
    return expectedHead?.trim()
      ? { sha: expectedHead.trim() }
      : { refusal: 'Cannot merge automatically: the server could not name the commit it verified' };
  }
  if (!workspaceHead?.trim()) return { refusal: 'Cannot merge: the server could not read the workspace HEAD it would verify' };
  if (expectedHead?.trim() && !sameKnownCommit(workspaceHead, expectedHead)) {
    return {
      refusal: `Cannot merge: the workspace HEAD ${short(workspaceHead)} is not the PR head ${short(expectedHead)}, `
        + `so verification would not check the commit that merges. ${WORKSPACE_REMEDY}`,
    };
  }
  return { sha: workspaceHead.trim() };
}

/**
 * Local verification checks the workspace tree, so the workspace HEAD must be
 * the target before it runs (`start`) and still be it once it passes (`end`).
 * Null when it is. An automatic merge's direct path never checked its worktree
 * before (only the PR head); this closes that too.
 */
export function verifiedTreeRefusal(
  targetSha: string,
  workspaceHead: string | null | undefined,
  when: 'start' | 'end',
): string | null {
  if (sameKnownCommit(workspaceHead, targetSha)) return null;
  return when === 'start'
    ? `Cannot merge: the workspace HEAD ${short(workspaceHead)} is not ${short(targetSha)}, the commit this merge lands, so local verification would check other code. ${WORKSPACE_REMEDY}`
    : `Cannot merge: the workspace HEAD moved to ${short(workspaceHead)} while verification ran on ${short(targetSha)}; merge again`;
}

/**
 * The refusal when the live PR head is not the verified target. Null when they
 * match, or when the live head is unknown: the caller then writes no stamp and
 * relies on the merge's head pin, which is the target too.
 */
export function verifiedHeadMoved(targetSha: string, liveHead: string | null | undefined): string | null {
  if (!liveHead?.trim() || sameKnownCommit(liveHead, targetSha)) return null;
  return `PR head moved since verification; retry the merge (verified ${short(targetSha)}, the PR head is now ${short(liveHead)})`;
}

/**
 * A polyrepo merge set: the head each repo's merge is pinned to, or the reason
 * the set may not merge. Every repo is checked before any merges, so one repo
 * whose workspace is not at its pushed branch cannot leave the others merged.
 * `read` returns the workspace HEAD and the freshly fetched `origin/<branch>`.
 */
export async function polyrepoMergeHeads<Repo extends { repoKey: string }>(
  repos: ReadonlyArray<Repo>,
  read: (repo: Repo) => Promise<{ workspace: string | null; remote: string | null }>,
): Promise<{ heads: Map<string, string> } | { refusal: string }> {
  const heads = new Map<string, string>();
  for (const repo of repos) {
    const { workspace, remote } = await read(repo);
    if (!workspace || !sameKnownCommit(workspace, remote)) {
      return {
        refusal: `Cannot merge: ${repo.repoKey}'s workspace HEAD ${short(workspace)} is not its pushed branch ${short(remote)}, `
          + 'so verification would not check the commit that merges; bring the workspace to the pushed branch, then merge again',
      };
    }
    heads.set(repo.repoKey, workspace.trim());
  }
  return { heads };
}

/**
 * `/forge-merge` checks the repository merge guards against the PR facts'
 * head. Its merge is pinned to that head when the artifact it lands is that PR,
 * so a push after the guards ran fails the merge instead of landing.
 */
export function guardedHeadPin(
  facts: { url: string | null; headSha: string | null },
  artifactUrl: string | null | undefined,
): { matchHeadCommit?: string } {
  const norm = (url: string): string => url.trim().replace(/\/+$/, '').toLowerCase();
  if (!facts.headSha?.trim() || !facts.url || !artifactUrl || norm(facts.url) !== norm(artifactUrl)) return {};
  return { matchHeadCommit: facts.headSha.trim() };
}
