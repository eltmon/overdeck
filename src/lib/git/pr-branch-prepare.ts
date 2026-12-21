/**
 * Prepare the local branch of an adopted PR at the PR's head (PAN-4605,
 * shared since PAN-6983). Two doors adopt a PR that was opened outside
 * Overdeck: single-repo PR workspace adoption (`pr-workspace-adoption.ts`)
 * and member adoption for a spanning issue (`member-adopt.ts`). Both must
 * bring `refs/heads/<branch>` to the PR head without ever losing a commit:
 *
 *   - absent: create it with `git branch --no-track <branch> <startRef>`
 *     (PAN-6734: `--track` rewrites the shared config file);
 *   - an ancestor of the head: move it with a compare-and-swap `update-ref`,
 *     which only moves the ref if it is still at the sha that was read;
 *   - at the head: leave it;
 *   - anything else may hold unpushed work, so it is reported `diverged`
 *     and left unchanged. Nothing here resets, forces or deletes a branch.
 *
 * The caller fetches first and has already checked that `startRef` is the
 * PR's reported head. `git` runs one git command in the repository.
 */
export type PrBranchPreparation =
  | { readonly kind: 'created' }
  | { readonly kind: 'fast-forwarded'; readonly from: string }
  | { readonly kind: 'current' }
  | { readonly kind: 'diverged'; readonly localSha: string };

export async function preparePrLocalBranch(
  git: (args: readonly string[]) => Promise<string>,
  branch: string,
  headSha: string,
  startRef: string,
): Promise<PrBranchPreparation> {
  const localSha = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => null);
  if (!localSha) {
    await git(['branch', '--no-track', branch, startRef]);
    return { kind: 'created' };
  }
  if (localSha === headSha) return { kind: 'current' };
  const isAncestor = await git(['merge-base', '--is-ancestor', localSha, headSha]).then(() => true, () => false);
  if (!isAncestor) return { kind: 'diverged', localSha };
  // Compare-and-swap: only moves the ref if it is still at localSha.
  await git(['update-ref', `refs/heads/${branch}`, headSha, localSha]);
  return { kind: 'fast-forwarded', from: localSha };
}
