/**
 * PAN-5773: the one commit a merge verifies, stamps and lands.
 *
 * `triggerMerge` checks CI on a commit, runs local verification in the
 * workspace, stamps `overdeck/review` and `overdeck/test` success statuses on a
 * commit, and squash-merges a commit. All four must be the same SHA, or
 * Overdeck writes success statuses on code it never verified and branch
 * protection accepts them. These helpers name that SHA and refuse when the
 * workspace or the PR head is somewhere else. They read git only through the
 * `GitRun` the caller passes, and never the forge.
 */

import { isOverdeckOwnedOnlyStatus, parsePorcelainStatusPaths } from '../../../../lib/state-plane.js';
import { reviewedHeadFor } from '../../../../lib/cloister/reviewed-heads.js';
import { doorMergeChainRefusal } from './polyrepo-member-update.js';
import { fetchAgain } from '../../../../lib/git/fetch-again.js';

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

/** Runs `git <args>` in one workspace; rejects on a nonzero exit. */
export type GitRun = (args: string) => Promise<{ stdout: string }>;

/**
 * A repo's workspace HEAD and pushed branch head; `unreadable` when the fetch
 * failed, `dirty` when a clean tree was asked for and the tree is not clean.
 */
export interface RepoHeads { workspace: string | null; remote: string | null; unreadable?: string; dirty?: string }

/** The workspace HEAD, or null when git cannot read it. */
export async function readWorkspaceHead(git: GitRun): Promise<string | null> {
  return (await git('rev-parse HEAD').catch(() => ({ stdout: '' }))).stdout.trim() || null;
}

/**
 * A repo's workspace HEAD and its freshly fetched `origin/<branch>`. A failed
 * fetch reads nothing: the cached tracking ref could be stale and still match.
 * With `cleanTreeOf` (the name a refusal gives the tree), it also reads the
 * tree's changes ({@link dirtyTreeRefusal}).
 */
export async function readRepoHeads(git: GitRun, sourceBranch: string, cleanTreeOf?: string): Promise<RepoHeads> {
  try {
    await fetchAgain(() => git(`fetch origin ${sourceBranch}`));
  } catch (error) {
    return { workspace: null, remote: null, unreadable: `git fetch origin ${sourceBranch} failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` };
  }
  const remote = (await git(`rev-parse origin/${sourceBranch}`).catch(() => ({ stdout: '' }))).stdout.trim() || null;
  const dirty = cleanTreeOf ? await dirtyTreeRefusal(git, cleanTreeOf) : null;
  return { workspace: await readWorkspaceHead(git), remote, ...(dirty ? { dirty } : {}) };
}

/**
 * PAN-5776: local verification checks the working tree, and a merge lands only
 * commits. A tracked change or an untracked file git does not ignore can make
 * the gates pass on code that never merges, so it refuses. Overdeck's own
 * files (`.pan/`, `.overdeck/` and the like, which server writers leave
 * uncommitted) do not count, nor do paths under an `exempt` prefix. A status
 * git cannot read refuses too. Null when the tree is clean.
 */
/** True when every path a porcelain line names (unquoted, both sides of a rename) is under an `exempt` prefix. */
function isExemptStatus(line: string, exempt: ReadonlyArray<string>): boolean {
  const paths = parsePorcelainStatusPaths(line);
  return exempt.length > 0 && paths.length > 0 && paths.every(path => exempt.some(prefix => path.startsWith(prefix)));
}

export async function dirtyTreeRefusal(git: GitRun, tree = 'the workspace', exempt: ReadonlyArray<string> = []): Promise<string | null> {
  let status: string;
  try {
    status = (await git('status --porcelain')).stdout;
  } catch (error) {
    return `Cannot merge: could not read the status of ${tree} (${error instanceof Error ? error.message.slice(0, 200) : String(error)}), so local verification could check uncommitted changes; merge again`;
  }
  const changes = status.split('\n')
    .filter(line => line.trim() && !isOverdeckOwnedOnlyStatus(line) && !isExemptStatus(line, exempt));
  if (changes.length === 0) return null;
  const listed = changes.slice(0, 5).map(line => line.slice(3).trim()).join(', ') + (changes.length > 5 ? `, and ${changes.length - 5} more` : '');
  return `Cannot merge: ${tree} has uncommitted changes (${listed}), which local verification would check but the merge would not land; `
    + 'commit and push them (they need a new review) or discard them, then merge again';
}

/**
 * PAN-5776: where a manual merge of one PR may start (a polyrepo repo starts
 * at {@link polyrepoMergeStart} instead). Every manual path pushes
 * from or verifies the workspace: the server rebase, the `.planning/` strip,
 * and local verification. A workspace ahead of the PR head (a `pan sync-main`
 * merge, which never pushes, or a commit made after the review) would carry
 * commits nobody reviewed into the merge, so it refuses before anything is
 * pushed or handed to the work agent. The PR head is the head the merge gate
 * passed; the freshly fetched pushed branch must still be it. Without a gated
 * head, the pushed branch is the PR head. Returns that head, which the server
 * rebase then starts from.
 */
export async function manualMergeStart(
  git: GitRun,
  branchName: string,
  gatedHead: string | null | undefined,
): Promise<{ head: string } | { refusal: string }> {
  const { workspace, remote, unreadable } = await readRepoHeads(git, branchName);
  if (unreadable) return { refusal: `Cannot merge: could not read the pushed branch ${branchName} (${unreadable}); merge again` };
  const gated = gatedHead?.trim() || null;
  if (gated && !sameKnownCommit(remote, gated)) {
    return { refusal: `Cannot merge: the PR head moved to ${short(remote)} after the merge gate passed ${short(gated)}; merge again to check the new head` };
  }
  const prHead = gated ?? remote;
  if (!workspace || !prHead || !sameKnownCommit(workspace, prHead)) {
    return {
      refusal: `Cannot merge: the workspace HEAD ${short(workspace)} is not the PR head ${short(prHead)}, `
        + `so the merge would push or verify commits nobody reviewed. ${WORKSPACE_REMEDY}`,
    };
  }
  return { head: prHead };
}

/**
 * PAN-5782: what the operator does about a polyrepo repo that is not at its
 * reviewed head. Pushing is not enough: the merge compares every repo with the
 * head its review recorded, so a pushed commit merges only after a new review.
 */
export function polyrepoRemedy(issueId: string): string {
  return `Commits pushed or left in the workspace after the review (including refused ones) need a new review: `
    + `push them and re-request review (\`pan review request ${issueId}\`), or reset the repo to its reviewed head, then merge again`;
}

/**
 * PAN-5782: where one repo of a polyrepo merge may start. The freshly fetched
 * pushed branch must be `reviewed[repoKey]`, the head the newest review
 * approval recorded for that repo, or that head followed only by clean merges
 * of the target (PAN-5815, the door's own, which a retry after a dashboard
 * restart finds) and bookkeeping-only commits (PAN-5814, such as a continue
 * file): {@link doorMergeChainRefusal}. The workspace HEAD must be one of:
 * - the pushed branch, the reviewed head, or an accepted commit between them
 *   (a run that pushed but did not move the workspace); the door moves it to
 *   the pushed branch and starts there;
 * - (PAN-5814) an accepted head ahead of the pushed branch that holds a clean
 *   merge of the target, such as `pan sync-main`'s, which it never pushes. The
 *   door starts there and pushes it as a fast-forward (`unpushed`), so the
 *   merge never drops it;
 * - (PAN-8279) an accepted head ahead of the pushed branch by planning notes
 *   only (`notes`). The door starts from the pushed branch and pushes nothing:
 *   it sets the notes aside and commits them again (`workspace-notes.ts`),
 *   because a push would start the forge's checks again.
 * A workspace and pushed branch that each hold commits the other lacks
 * refuse. A repo with no recorded head refuses; nothing falls back to the
 * pushed branch. Returns the head the door starts from, the reviewed head
 * every later check compares with, and the workspace HEAD.
 */
export async function polyrepoMergeStart(
  git: GitRun,
  repo: { repoKey: string; sourceBranch: string; targetBranch: string },
  issueId: string,
  reviewed: Readonly<Record<string, string>>,
): Promise<{ head: string; reviewedHead: string; workspace: string; unpushed?: true; notes?: true } | { refusal: string }> {
  const recorded = reviewedHeadFor(reviewed, repo.repoKey, issueId);
  if ('refusal' in recorded) return recorded;
  const reviewedHead = recorded.head;
  const { workspace, remote, unreadable } = await readRepoHeads(git, repo.sourceBranch);
  if (unreadable) return { refusal: `Cannot merge: could not read ${repo.repoKey}'s pushed branch (${unreadable}); merge again` };
  const doorMerged = (head: string) => doorMergeChainRefusal(git, { repoKey: repo.repoKey, reviewedHead, head, targetBranch: repo.targetBranch });
  const remoteRefusal = !remote ? 'no pushed head' : sameKnownCommit(remote, reviewedHead) ? null : await doorMerged(remote);
  // A check git could not run is not proof of unreviewed commits: say so, so the operator retries instead of re-reviewing.
  if (remoteRefusal?.startsWith('Cannot merge: could not check')) return { refusal: remoteRefusal };
  if (!remote || remoteRefusal) {
    return { refusal: `Cannot merge: ${repo.repoKey}'s pushed branch is at ${short(remote)}, not its reviewed head ${short(reviewedHead)}. ${polyrepoRemedy(issueId)}` };
  }
  const refuseWorkspace = { refusal: `Cannot merge: ${repo.repoKey}'s workspace HEAD ${short(workspace)} is not its reviewed head ${short(reviewedHead)}, so the merge would push or verify commits nobody reviewed. ${polyrepoRemedy(issueId)}` };
  if (!workspace) return refuseWorkspace;
  const start = { head: remote.trim(), reviewedHead, workspace: workspace.trim() };
  if (sameKnownCommit(workspace, remote) || sameKnownCommit(workspace, reviewedHead)) return start;
  const workspaceRefusal = await doorMerged(workspace);
  if (workspaceRefusal?.startsWith('Cannot merge: could not check')) return { refusal: workspaceRefusal };
  if (workspaceRefusal) return refuseWorkspace;
  const isAncestor = (ancestor: string, of: string) => git(`merge-base --is-ancestor ${ancestor} ${of}`).then(() => true, () => false);
  if (await isAncestor(workspace, remote)) return start;
  if (!await isAncestor(remote, workspace)) return refuseWorkspace;
  try {
    const merge = (await git(`rev-list --min-parents=2 --max-count=1 ${start.head}..${start.workspace}`)).stdout.trim();
    return merge ? { ...start, head: start.workspace, unpushed: true } : { ...start, notes: true };
  } catch (error) {
    return { refusal: `Cannot merge: could not check ${repo.repoKey}'s commits above its pushed branch ${short(remote)} (${error instanceof Error ? error.message.slice(0, 200) : String(error)}); merge again` };
  }
}

/**
 * A polyrepo merge set: the head each repo's merge is pinned to, or the reason
 * the set may not merge. Every repo is checked before any merges, so one repo
 * whose workspace is not at its pushed branch cannot leave the others merged.
 * `read` returns the workspace HEAD and the freshly fetched `origin/<branch>`.
 */
export async function polyrepoMergeHeads<Repo extends { repoKey: string }>(
  repos: ReadonlyArray<Repo>,
  read: (repo: Repo) => Promise<RepoHeads>,
): Promise<{ heads: Map<string, string> } | { refusal: string }> {
  const heads = new Map<string, string>();
  for (const repo of repos) {
    const { workspace, remote, unreadable, dirty } = await read(repo);
    if (unreadable) return { refusal: `Cannot merge: could not read ${repo.repoKey}'s pushed branch (${unreadable}); merge again` };
    if (!workspace || !sameKnownCommit(workspace, remote)) {
      return {
        refusal: `Cannot merge: ${repo.repoKey}'s workspace HEAD ${short(workspace)} is not its pushed branch ${short(remote)}, `
          + 'so verification would not check the commit that merges; bring the workspace to the pushed branch, then merge again',
      };
    }
    if (dirty) return { refusal: dirty };
    heads.set(repo.repoKey, workspace.trim());
  }
  return { heads };
}

/**
 * After the gates, before the first merge: the refusal when any repo's
 * workspace HEAD is no longer the head recorded before its gates ran, so the
 * gates verified a commit that the pinned merge would not land.
 */
export async function polyrepoHeadMoved(
  heads: ReadonlyMap<string, string>,
  readHead: (repoKey: string) => Promise<string | null>,
): Promise<string | null> {
  for (const [repoKey, recorded] of heads) {
    const now = await readHead(repoKey);
    if (!sameKnownCommit(now, recorded)) {
      return `Cannot merge: ${repoKey}'s workspace HEAD moved to ${short(now)} while its gates ran on ${short(recorded)}; no repo was merged, merge again`;
    }
  }
  return null;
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
