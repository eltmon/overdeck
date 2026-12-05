/**
 * Why nothing in a project merges without an operator click (PAN-5965), or
 * null when the per-PR auto-merge scheduler can schedule its PRs. The one
 * answer for `perPrTrainActiveForProject` (merge-path-owner.ts) and the
 * merge-train board's `manualMerge` field, so the page and mergePathOwner
 * cannot disagree. The scheduler keeps its own checks. First match wins: the server kill switch
 * (`OVERDECK_DISABLE_AUTO_MERGE=1`), then a single-repo GitLab forge (the
 * scheduler skips it until a GitLab approval is bound to a head, PAN-6075).
 * A polyrepo workspace auto-merges (PAN-6070): its merge set is pinned to
 * the server's reviewed heads, so it answers null and `forge` is never read.
 */
export type ManualMergeReason = 'disabled' | 'gitlab';

export function manualMergeReason(input: {
  env: NodeJS.ProcessEnv;
  workspaceType: string | undefined;
  forge: () => 'github' | 'gitlab';
}): ManualMergeReason | null {
  if (input.env.OVERDECK_DISABLE_AUTO_MERGE === '1') return 'disabled';
  // PAN-6070: polyrepo merge sets auto-merge, pinned to the server's reviewed heads; forge is not read.
  if (input.workspaceType === 'polyrepo') return null;
  return input.forge() === 'gitlab' ? 'gitlab' : null;
}
