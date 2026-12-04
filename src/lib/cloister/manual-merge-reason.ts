/**
 * Why nothing in a project merges without an operator click (PAN-5965), or
 * null when the per-PR auto-merge scheduler can schedule its PRs. The one
 * answer for `perPrTrainActiveForProject` (merge-path-owner.ts) and the
 * merge-train board's `manualMerge` field, so the page and mergePathOwner
 * cannot disagree. The scheduler keeps its own checks. First match wins: the server kill switch
 * (`OVERDECK_DISABLE_AUTO_MERGE=1`), a polyrepo workspace (merge-ops.ts
 * refuses automatic polyrepo merges), a GitLab forge (the scheduler skips
 * GitLab projects). `forge` is read only when the first two do not match.
 */
export type ManualMergeReason = 'disabled' | 'polyrepo' | 'gitlab';

export function manualMergeReason(input: {
  env: NodeJS.ProcessEnv;
  workspaceType: string | undefined;
  forge: () => 'github' | 'gitlab';
}): ManualMergeReason | null {
  if (input.env.OVERDECK_DISABLE_AUTO_MERGE === '1') return 'disabled';
  if (input.workspaceType === 'polyrepo') return 'polyrepo';
  return input.forge() === 'gitlab' ? 'gitlab' : null;
}
