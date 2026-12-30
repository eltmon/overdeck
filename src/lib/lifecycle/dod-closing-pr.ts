/**
 * PAN-5999: the merged PR that closed an issue by a closing reference, for an
 * issue whose own branch has no PR (one PR fixed two linked issues). Read only
 * by close-out's DoD rows 1, 2 and 4: `fetchIssuePullRequest` still answers
 * "the PR of this issue's branch" for the merge gate, the reaper and the PR tab.
 * The PR must pass the reaper's merge proof (PAN-5979).
 */
import { runGh } from '../github-quota/run-gh.js';
import { fetchPullRequestByNumber, type IssuePrEndpointResponse, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { requiresMergeSet } from '../merge-set.js';
import { resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { codeRepositoryFor } from './code-repository.js';
import { PullRequestReadError, readPullRequestWithRetry } from './dod-pr-read.js';
import type { LifecycleContext } from './types.js';
import { mergeCommitOidOf, mergedIntoTargetRefusal, resolveTargetComparison } from './verify-merged.js';

const CLOSING_PRS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    closedByPullRequestsReferences(first: 50, includeClosedPrs: true) {
      nodes { number state mergedAt headRefName repository { nameWithOwner } }
    }
  } }
}`;

export interface ClosingPullRequestRef {
  number: number;
  state: string;
  mergedAt?: string | null;
  headRefName?: string;
  repository: { nameWithOwner: string };
}

/** `pr` is set only when the merge is proven; `note` says which PR was used, or why none was. */
export interface ClosingPullRequest {
  pr: IssuePullRequestData | null;
  note?: string;
  /** Every read attempt failed: a failed read is never "no PR" (PAN-4821). */
  readError?: string;
}

export interface ClosingPullRequestDeps {
  listClosingPullRequests: (github: NonNullable<LifecycleContext['github']>) => Promise<ClosingPullRequestRef[]>;
  fetchPullRequest: (issueId: string, repoArg: string, prNumber: number) => Promise<IssuePrEndpointResponse>;
  resolveRepos: (issueId: string) => ResolvedProjectRepo[] | null;
  /**
   * PAN-6944: the issue spans registered projects, so one PR cannot prove it
   * landed. `requiresMergeSet` without the project's config by default: the
   * repo count already covers an umbrella project. A failed read throws.
   */
  spansProjects?: (issueId: string) => boolean;
}

/** Every pull request GitHub links to the issue by a closing reference, merged or not. Throws when the read fails. */
export async function listClosingPullRequests({ owner, repo, number }: NonNullable<LifecycleContext['github']>): Promise<ClosingPullRequestRef[]> {
  const { stdout } = await runGh(
    ['api', 'graphql', '-f', `query=${CLOSING_PRS_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`],
    { timeout: 15000 },
  );
  const nodes = JSON.parse(stdout)?.data?.repository?.issue?.closedByPullRequestsReferences?.nodes;
  if (!Array.isArray(nodes)) throw new Error('closing pull request lookup returned no issue');
  return nodes as ClosingPullRequestRef[];
}

export const defaultClosingPullRequestDeps: ClosingPullRequestDeps = {
  listClosingPullRequests,
  fetchPullRequest: fetchPullRequestByNumber,
  resolveRepos: resolveProjectReposForIssue,
};

/**
 * Row 4 for an issue with no PR of its own and no own branch work on the target
 * (PAN-6837: a landing without a PR outranks an older closing PR). A proven
 * closing PR passes the row only when the own branch is absent; unmerged own
 * work keeps its miss. An unexpected read error is recorded on the rows and never
 * rejects the gate (PAN-6841).
 */
export async function applyClosingPullRequest(
  ctx: LifecycleContext,
  merged: { status: string; observed: string; mergedAt?: string; mergeCommit?: string; closing?: ClosingPullRequest },
  branchAbsent: boolean,
  read: (ctx: LifecycleContext) => Promise<ClosingPullRequest>,
): Promise<void> {
  const closing = await read(ctx).catch((error: unknown): ClosingPullRequest => ({
    pr: null,
    readError: `closing pull request read failed: ${error instanceof Error ? error.message : String(error)}`,
  }));
  merged.closing = closing;
  const text = closing.note ?? closing.readError;
  if (text) merged.observed += `; ${text}`;
  if (!closing.pr) return;
  merged.observed += `, merged at ${closing.pr.mergedAt}`;
  merged.mergedAt = closing.pr.mergedAt;
  merged.mergeCommit = mergeCommitOidOf(closing.pr.mergeCommit) ?? undefined;
  if (branchAbsent) merged.status = 'pass';
}

/**
 * PAN-7265: a pull request of another branch may have finished the issue after its own one merged. The rows for
 * green CI on main and for the deploy then read that merge.
 */
export function applyFinishingMerge(ctx: LifecycleContext, merged: { status: string; observed: string; mergedAt?: string; mergeCommit?: string }): void {
  const finishing = ctx.finishingMerge;
  if (merged.status !== 'pass' || !finishing?.mergeCommit || !(Date.parse(finishing.mergedAt) > Date.parse(merged.mergedAt ?? ''))) return;
  merged.mergedAt = finishing.mergedAt;
  merged.mergeCommit = finishing.mergeCommit;
  merged.observed += `; finished by a later merge at ${finishing.mergedAt}`;
}

export async function readClosingPullRequest(
  ctx: LifecycleContext,
  deps: ClosingPullRequestDeps = defaultClosingPullRequestDeps,
): Promise<ClosingPullRequest> {
  const { github } = ctx;
  const code = codeRepositoryFor(ctx);
  if (!github || !code) return { pr: null };
  const repos = (deps.resolveRepos(ctx.issueId) ?? []).filter(repo => repo.required);
  // One PR does not prove that a polyrepo or spanning issue landed in every member.
  if (repos.length > 1 || (deps.spansProjects ?? ((id: string) => requiresMergeSet(id, null)))(ctx.issueId)) return { pr: null };
  const root = { dir: repos[0]?.repoPath ?? ctx.projectPath, targetBranch: repos[0]?.targetBranch ?? 'main' };
  const repoArg = `${code.owner}/${code.repo}`;
  let refusals: string[] = [];

  const find = async (): Promise<IssuePullRequestData | null> => {
    refusals = [];
    const merged = (await deps.listClosingPullRequests(github))
      .filter(ref => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === repoArg.toLowerCase())
      .sort((a, b) => (Date.parse(b.mergedAt ?? '') || 0) - (Date.parse(a.mergedAt ?? '') || 0));
    if (merged.length === 0) return null;

    const comparison = await resolveTargetComparison(root.dir, root.targetBranch);
    if (comparison.ref === null) throw new Error(comparison.error);
    for (const ref of merged) {
      const { pr, error } = await deps.fetchPullRequest(ctx.issueId, repoArg, ref.number);
      if (error || !pr) throw new Error(error ?? `PR #${ref.number} could not be read`);
      const refusal = await mergedIntoTargetRefusal(root, {
        number: pr.number,
        headRefOid: pr.headRefOid ?? '',
        baseRefName: pr.baseRefName,
        mergeCommitOid: mergeCommitOidOf(pr.mergeCommit),
        isCrossRepository: pr.isCrossRepository,
      }, comparison.ref);
      if (!refusal) return pr;
      refusals.push(refusal);
    }
    return null;
  };

  try {
    const pr = await readPullRequestWithRetry(async issueId => ({ issueId, pr: await find() }), ctx.issueId);
    if (pr) return { pr, note: `PR #${pr.number} (${pr.headRefName}) closes ${ctx.issueId.toUpperCase()} by reference` };
    return refusals.length > 0 ? { pr: null, note: `closing pull request refused: ${refusals.join('; ')}` } : { pr: null };
  } catch (error) {
    if (!(error instanceof PullRequestReadError)) throw error;
    return { pr: null, readError: `closing ${error.message}` };
  }
}
