import { listPullRequestsForHead } from '../github-app.js';
import { appCoversRepo } from '../github-app-installations.js';
import { runGh } from '../github-quota/run-gh.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';

export async function verifyMergedBeforeLifecycle(
  issueId: string,
  projectPath: string,
  sourceBranch?: string,
  options?: { allowVerifiedNoPrMerge?: boolean },
): Promise<{ merged: boolean; reason: string }> {
  // PAN-1531: single merge oracle — GitHub PR API is the authoritative answer
  // for "is this PR merged." Non-GitHub projects still require manual confirmation.
  const branchName = sourceBranch?.trim() || `feature/${issueId.toLowerCase()}`;

  const ghResolved = resolveGitHubPullRequestRepo(issueId);
  if (!ghResolved) {
    return { merged: false, reason: `Non-GitHub project for ${issueId}; merge state cannot be auto-verified` };
  }

  const { owner, repo } = ghResolved;
  try {
    if (await appCoversRepo(owner, repo)) {
      const prs = await listPullRequestsForHead(owner, repo, branchName, 'all');
      const mergedPr = prs.find((pr) => pr.merged || pr.mergedAt || pr.mergeCommit);
      if (mergedPr) {
        return { merged: true, reason: `GitHub PR #${mergedPr.number} is merged` };
      }
      if (prs.length === 0) {
        if (options?.allowVerifiedNoPrMerge) {
          return { merged: true, reason: `No PR found for ${branchName}; accepting caller-verified non-PR merge` };
        }
        return { merged: false, reason: `No PR found for ${branchName}; refusing to infer merge from branch state alone` };
      }
      return { merged: false, reason: `GitHub PR for ${branchName} is open and not merged` };
    }

    const { stdout } = await runGh(
      ['pr', 'list', '--repo', `${owner}/${repo}`, '--state', 'all', '--head', branchName, '--json', 'number,mergedAt,mergeCommit,isCrossRepository', '--limit', '100'],
      { caller: 'merge', cwd: projectPath, timeout: 0 },
    );
    const prs = ownRepositoryRows(JSON.parse(stdout || '[]') as Array<{ number: number; state: 'open' | 'closed' | 'MERGED'; mergedAt: string | null; isCrossRepository?: boolean }>);
    const mergedPr = prs.find((pr) => (pr.state === 'closed' || pr.state === 'MERGED') && pr.mergedAt != null);
    if (mergedPr) {
      return { merged: true, reason: `GitHub PR #${mergedPr.number} is merged` };
    }
    if (prs.length === 0) {
      if (options?.allowVerifiedNoPrMerge) {
        return { merged: true, reason: `No PR found for ${branchName}; accepting caller-verified non-PR merge` };
      }
      return { merged: false, reason: `No PR found for ${branchName}; refusing to infer merge from branch state alone` };
    }
    return { merged: false, reason: `GitHub PR for ${branchName} is open and not merged` };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message.slice(0, 200) : 'unknown';
    return { merged: false, reason: `Unable to verify merge state for ${branchName} via GitHub PR API: ${message}` };
  }
}
