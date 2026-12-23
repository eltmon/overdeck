/**
 * Why nothing in a project merges without an operator click (PAN-5965), or
 * null when the per-PR auto-merge scheduler can schedule its PRs. The one
 * answer for `perPrTrainActiveForProject` (merge-path-owner.ts) and the
 * merge-train board's `manualMerge` field, so the page and mergePathOwner
 * cannot disagree. The scheduler keeps its own checks. First match wins: the server kill switch
 * (`OVERDECK_DISABLE_AUTO_MERGE=1`), then a single-repo GitLab forge (the
 * scheduler skips it until a GitLab approval is bound to a head, PAN-6075).
 * A polyrepo workspace auto-merges (PAN-6070), its merge set pinned to the
 * server's reviewed heads, only once its project opts in
 * (`auto_merge_polyrepo: true`); until then it answers 'polyrepo'. `forge` is
 * never read for a polyrepo workspace. PAN-6944: an issue that spans
 * registered projects (`mergeSet`, from `requiresMergeSet`) merges as a merge
 * set even when its home is single-repo, so it answers the same way.
 */
export type ManualMergeReason = 'disabled' | 'polyrepo' | 'gitlab';

export function manualMergeReason(input: {
  env: NodeJS.ProcessEnv;
  workspaceType: string | undefined;
  forge: () => 'github' | 'gitlab';
  /** PAN-6070: the project sets `auto_merge_polyrepo: true`; absent means it has not opted in. */
  polyrepoAutoMerge?: boolean;
  /** PAN-6944: the issue merges through its full merge set (`requiresMergeSet`); absent means project-level. */
  mergeSet?: boolean;
}): ManualMergeReason | null {
  if (input.env.OVERDECK_DISABLE_AUTO_MERGE === '1') return 'disabled';
  // PAN-6070: polyrepo merge sets auto-merge only by opt-in, pinned to the server's reviewed heads; forge is not read.
  if (input.workspaceType === 'polyrepo' || input.mergeSet === true) return input.polyrepoAutoMerge === true ? null : 'polyrepo';
  return input.forge() === 'gitlab' ? 'gitlab' : null;
}
