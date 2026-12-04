/**
 * PAN-5995: the git checks a resumed polyrepo promote makes before it lands
 * anything. A partially promoted generation has repos stamped `promoted_at`
 * and repos still pending. Before the promote skips the first and lands the
 * second, it confirms:
 *
 * - each stamped repo really merged on its target ({@link landedStampRefusal});
 * - each pending repo's uat branch is still at the head assembly pushed
 *   ({@link movedUatHeads}), so only the tested tree lands.
 *
 * Split out of uat-promote.ts. Structural git types, so this module imports
 * nothing from it.
 */
import type { UatGenerationRepo } from '../overdeck/merge-types.js';

/** PAN-5995: where a refusal sends the operator when a resume can never prove its state. */
export const ABANDON_HINT = 'if the batch cannot be finished, abandon it with `pan merge void <generation> --abandon-partial --reason <text>`';

interface ResumeRepoGit {
  findLandedMerge(branchName: string, recordedHead: string): Promise<string | null>;
  uatBranchHead?(branchName: string): Promise<string | null>;
}

const firstLine = (err: unknown) => (err instanceof Error ? err.message.split('\n')[0] : String(err));

/** Why a stamped repo cannot be confirmed merged on its target, or null when it can. */
export async function landedStampRefusal(repo: UatGenerationRepo, git: ResumeRepoGit | undefined): Promise<string | null> {
  if (!git) return 'there are no promote git deps for it, so its merge cannot be confirmed';
  // The head assembly recorded is what was tested; without it, a merge of a rewritten branch could pass.
  if (!repo.headSha) return `assembly recorded no uat head for it, so its merge cannot be proven; ${ABANDON_HINT}`;
  try {
    if (await git.findLandedMerge(repo.branch, repo.headSha)) return null;
  } catch (err) {
    return `confirming its merge failed (${firstLine(err)})`;
  }
  return `it is stamped promoted at ${repo.promotedAt}, but its recorded uat head is not contained in ${repo.targetBranch ?? 'main'} (or ${repo.branch} was rewritten since assembly)`;
}

/** Pending repos whose uat branch is not at the head assembly recorded, each with the reason. */
export async function movedUatHeads(
  pending: readonly UatGenerationRepo[],
  repoGit: ReadonlyMap<string, ResumeRepoGit>,
): Promise<Array<{ repoKey: string; why: string }>> {
  const moved: Array<{ repoKey: string; why: string }> = [];
  for (const repo of pending) {
    const git = repoGit.get(repo.repoKey);
    if (!repo.headSha) { moved.push({ repoKey: repo.repoKey, why: `assembly recorded no uat head for it; ${ABANDON_HINT}` }); continue; }
    if (!git?.uatBranchHead) { moved.push({ repoKey: repo.repoKey, why: 'its uat head cannot be read' }); continue; }
    let head: string | null;
    try {
      head = await git.uatBranchHead(repo.branch);
    } catch (err) {
      moved.push({ repoKey: repo.repoKey, why: `reading its uat head failed (${firstLine(err)})` });
      continue;
    }
    if (head === null) moved.push({ repoKey: repo.repoKey, why: `${repo.branch} no longer exists on origin` });
    else if (head !== repo.headSha) moved.push({ repoKey: repo.repoKey, why: `${repo.branch} moved from ${repo.headSha.slice(0, 9)} to ${head.slice(0, 9)} since assembly` });
  }
  return moved;
}
