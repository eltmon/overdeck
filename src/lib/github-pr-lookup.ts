import { isGitHubAppConfigured, listPullRequestsForHead, type GitHubPullRequestForHead } from './github-app.js';
import { appCoversRepo } from './github-app-installations.js';
import { selectPullRequestForHead } from './github-pr-selection.js';
import { runGh } from './github-quota/run-gh.js';
import { ownRepositoryRows } from './pr-head-repository.js';

export function githubPrLookupSource(): string {
  return isGitHubAppConfigured() ? 'GitHub App PR lookup' : 'gh pr list';
}

export interface BranchPullRequest {
  number: number;
  state: string;
  mergedAt: string | null;
}

/** Every pull request of a branch of the repository itself, whatever its state. */
export type ListBranchPullRequests = (owner: string, repo: string, branchName: string) => Promise<GitHubPullRequestForHead[]>;

export const listBranchPullRequests: ListBranchPullRequests = async (owner, repo, branchName) => (
  (await appCoversRepo(owner, repo)) ? listPullRequestsForHead(owner, repo, branchName, 'all') : listPullRequestsWithGh(owner, repo, branchName));

/**
 * PAN-7497: one live answer for the steps of one action that follow each other within seconds. Make a new one for each
 * action. A failed read is not kept, so the next step asks for itself.
 */
export function branchPullRequestsOnce(list: ListBranchPullRequests = listBranchPullRequests): ListBranchPullRequests {
  const answers = new Map<string, ReturnType<ListBranchPullRequests>>();
  return (owner, repo, branchName) => {
    const key = `${owner}/${repo}`.toLowerCase() + `:${branchName}`;
    const known = answers.get(key);
    if (known) return known;
    const answer = list(owner, repo, branchName);
    answers.set(key, answer);
    answer.catch(() => { answers.delete(key); });
    return answer;
  };
}

/**
 * The PR the merge gate judges for a branch (PAN-4263): open (most recently
 * updated) above merged (most recent merge) above closed. Both the REST list
 * and `gh pr list` sort by creation, so the first row can be a newer closed PR.
 */
export async function lookupPullRequestForBranch(
  owner: string,
  repo: string,
  branchName: string,
  list: ListBranchPullRequests = listBranchPullRequests,
): Promise<BranchPullRequest | null> {
  const prs = await list(owner, repo, branchName);
  const pr = selectPullRequestForHead(prs, { includeClosed: true });
  if (!pr) return null;
  return {
    number: pr.number,
    state: pr.merged ? 'MERGED' : pr.state.toUpperCase(),
    mergedAt: pr.mergedAt,
  };
}

async function listPullRequestsWithGh(
  owner: string,
  repo: string,
  branchName: string,
): Promise<GitHubPullRequestForHead[]> {
  // PAN-6442: through runGh, so the read is metered and honors the quota pause gate.
  const { stdout } = await runGh(
    [
      'pr', 'list',
      '--repo', `${owner}/${repo}`,
      '--head', branchName,
      '--state', 'all',
      '--json', 'number,state,mergedAt,updatedAt,headRefOid,isCrossRepository',
      '--limit', '100',
    ],
    { fallbackCaller: 'pr-facts', timeout: 15_000 },
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  const rows = JSON.parse(trimmed) as Array<{
    number?: number;
    state?: string;
    mergedAt?: string | null;
    updatedAt?: string | null;
    headRefOid?: string;
    isCrossRepository?: boolean;
  }>;
  return ownRepositoryRows(rows)
    .filter((row) => Number.isFinite(row.number))
    .map((row) => {
      const state = typeof row.state === 'string' ? row.state.toUpperCase() : 'CLOSED';
      return {
        number: row.number as number,
        state: state === 'OPEN' ? 'open' : 'closed',
        merged: state === 'MERGED',
        mergedAt: typeof row.mergedAt === 'string' ? row.mergedAt : null,
        mergeCommit: null,
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
        ...(row.headRefOid ? { headSha: row.headRefOid } : {}),
      };
    });
}

export async function lookupPullRequestNumberForBranch(
  owner: string,
  repo: string,
  branchName: string,
  list?: ListBranchPullRequests,
): Promise<number | null> {
  return (await lookupPullRequestForBranch(owner, repo, branchName, list))?.number ?? null;
}
