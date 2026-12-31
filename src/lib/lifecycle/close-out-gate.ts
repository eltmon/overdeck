/**
 * PAN-7465: the Definition-of-Done gate over the facts of one live question
 * (`close-out-facts.ts`). The rows and their rules are those of `dod-gate.ts`;
 * only where they read is replaced.
 *
 * A part that GitHub did not answer fails its row as a failed read always did.
 * A part with more than one page is read as before.
 */
import { mapGitHubStateToCanonical } from '../../core/state-mapping.js';
import { hasEpicLabel } from '../backlog/pickup.js';
import { selectPullRequestForHead } from '../github-pr-selection.js';
import { chooseAmongBranches, fetchIssuePullRequest, type IssuePrEndpointResponse, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { resolveTrackerType } from '../tracker-utils.js';
import { adoptedHomePullRequest, hasRegisteredMembers, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { MORE_THAN_ONE_PAGE, readCheckRunsOf, readCloseOutFacts, readLastLook, type AskGitHub, type CloseOutFacts, type Fact } from './close-out-facts.js';
import { commitIsMerged, defaultHoldDeps, listPullRequests, readIssueHistory, type CloseOutHoldDeps, type PullRequestText } from './close-out-holds.js';
import { listClosingPullRequests, readClosingPullRequest, defaultClosingPullRequestDeps } from './dod-closing-pr.js';
import {
  checkMainVerifyRow, checkMergedRow, checkPostMergeRow, checkReviewRow, checkTestsRow, checkVerificationRow, configuredMainVerifyChecks,
  defaultDeps, defaultEvaluateDodGateDeps, defaultMainVerifyRowDeps, defaultMergedRowDeps, type EvaluateDodGateDeps,
} from './dod-gate.js';
import { defaultPostMergeRowDeps } from './dod-post-merge-row.js';
import { settleGatheredMainVerify } from './dod-gathered.js';
import { LATER_GREEN_SCAN_LIMIT } from './dod-later-green.js';
import { readPullRequestWithRetry } from './dod-pr-read.js';
import type { LifecycleContext } from './types.js';
import { verifyBranchMergedImpl } from './verify-merged.js';

/** The branches that can carry the issue's pull request, in the order `fetchIssuePullRequest` asks them. */
const branchesOf = (issueId: string): string[] => [...new Set([
  reviewBranchFor(issueId), `feature/${issueId.toLowerCase()}`, `strike/${issueId.toLowerCase()}`,
])];

/** One repository on GitHub, and it holds the ticket too (PAN-8020). Every other issue is read as before. */
export function oneQuestionAnswers(ctx: LifecycleContext): ctx is LifecycleContext & { github: NonNullable<LifecycleContext['github']> } {
  if (!ctx.github || hasRegisteredMembers(ctx.issueId) || resolveTrackerType(ctx.issueId) !== 'github' || splitProjectOf(ctx.issueId)) return false;
  const repos = resolveProjectReposForIssue(ctx.issueId) ?? [];
  const required = repos.filter((repo) => repo.required);
  // The holds read every repository on GitHub, a read-only one as well.
  return required.length <= 1 && required.every((repo) => repo.forge === 'github') && repos.filter((repo) => repo.forge === 'github').length <= 1;
}

export function readFactsOf(ctx: LifecycleContext & { github: NonNullable<LifecycleContext['github']> }, ask?: AskGitHub): Promise<CloseOutFacts> {
  return readCloseOutFacts({ github: ctx.github, issueId: ctx.issueId, branches: branchesOf(ctx.issueId) }, ask);
}

export function lastLookOf(ctx: LifecycleContext & { github: NonNullable<LifecycleContext['github']> }, facts: CloseOutFacts, ask?: AskGitHub): Promise<string | null> {
  return readLastLook({ github: ctx.github, issueId: ctx.issueId, branches: branchesOf(ctx.issueId) }, facts, ask);
}

/** Facts that somebody read a moment ago are still good for the gate; the last look compares with them. */
export const FACTS_FRESH_MS = 30_000;

/** When the issue was closed out before, from the facts; null when it was not, or that is not known (`readCompletedCloseOut`). */
export function completedCloseOut({ issue }: CloseOutFacts): string | null {
  if ('error' in issue || !issue.value.closed || !issue.value.labels.some(({ name }) => name.toLowerCase() === 'closed-out')) return null;
  return issue.value.closedAt ?? 'unknown';
}

/** The answer, or what `before` reads when it had more than one page. Throws when GitHub did not say it. */
async function known<T>(fact: Fact<T> | undefined, before: () => Promise<T>): Promise<T> {
  if (fact && 'value' in fact) return fact.value;
  if (!fact || fact.error === MORE_THAN_ONE_PAGE) return before();
  throw new Error(fact.error);
}

const asHead = (pr: IssuePullRequestData) => ({
  number: pr.number, state: pr.state === 'OPEN' ? 'open' as const : 'closed' as const, merged: pr.state === 'MERGED',
  mergedAt: pr.mergedAt ?? null, mergeCommit: null, updatedAt: pr.updatedAt,
});

/** What `fetchIssuePullRequest` answers: the same choice among the same pull requests. */
export async function pullRequestOf(facts: CloseOutFacts, issueId: string): Promise<IssuePrEndpointResponse> {
  const id = issueId.toUpperCase();
  const answers = [...facts.onBranch.values()];
  if (answers.some((answer) => 'error' in answer && answer.error === MORE_THAN_ONE_PAGE)) return fetchIssuePullRequest(issueId);
  const failed = answers.find((answer) => 'error' in answer);
  if (failed && 'error' in failed) return { issueId: id, pr: null, error: failed.error };
  const lists = answers.map((answer) => ('value' in answer ? answer.value : []));
  const adopted = adoptedHomePullRequest(issueId);
  if (adopted !== null) {
    const pr = lists.flat().find(({ number }) => number === adopted);
    return pr ? { issueId: id, pr } : fetchIssuePullRequest(issueId);
  }
  const ofBranch = lists.flatMap((prs) => {
    const chosen = selectPullRequestForHead(prs.map(asHead), { includeClosed: true });
    return prs.filter(({ number }) => number === chosen?.number);
  });
  return { issueId: id, pr: chooseAmongBranches(ofBranch.map((pr) => ({ pr, state: pr.state, mergedAt: pr.mergedAt ?? null })))?.pr ?? null };
}

/** The merged pull request of the issue, when the facts alone say it (PAN-7527). Asks nothing. */
export async function mergedPullRequestIn(facts: CloseOutFacts, issueId: string): Promise<IssuePrEndpointResponse | null> {
  if (adoptedHomePullRequest(issueId) !== null || [...facts.onBranch.values()].some((answer) => 'error' in answer)) return null;
  const answer = await pullRequestOf(facts, issueId);
  return answer.pr?.mergedAt ? answer : null;
}

/** The dependencies of `readCloseOutHolds`, reading from the facts. */
export function holdDepsOf(facts: CloseOutFacts, { github }: { github: NonNullable<LifecycleContext['github']> }): Partial<CloseOutHoldDeps> {
  const slug = `${github.owner}/${github.repo}`.toLowerCase();
  const text = ({ number, title, body, headRefName, mergedAt, isCrossRepository }: IssuePullRequestData): PullRequestText => (
    { number, title, body, headRefName, mergedAt: mergedAt ?? null, isCrossRepository });
  return {
    listClosingPullRequests: (of) => known(facts.closing, () => listClosingPullRequests(of)),
    readHistory: async () => {
      if ('error' in facts.events) throw new Error(facts.events.error);
      return readIssueHistory(facts.events.value.labeled, facts.events.value.reopened);
    },
    listPullRequests: async (of, which) => {
      // Another repository, and a part with more than one page, are read as before.
      const before = () => listPullRequests(of, which, defaultHoldDeps);
      if (of.toLowerCase() !== slug) return before();
      if (which === 'open') return known<PullRequestText[]>(facts.open, before);
      const onBranch = facts.onBranch.get(which.mergedFrom);
      return onBranch && 'value' in onBranch ? onBranch.value.filter(({ state }) => state === 'MERGED').map(text) : known<PullRequestText[]>(onBranch, before);
    },
    listRemoteBranches: (path, pattern) => known(
      'value' in facts.pushed ? { value: facts.pushed.value.map(({ name, sha }) => `${sha}\trefs/heads/${name}`).join('\n') } : facts.pushed,
      () => defaultHoldDeps.listRemoteBranches(path, pattern),
    ),
    commitIsMerged: async (of, sha) => (of.toLowerCase() === slug && 'value' in facts.pushed && facts.pushed.value.some((branch) => branch.sha === sha && branch.mergedIn.length > 0))
      || commitIsMerged(of, sha),
  };
}

/**
 * The dependencies of `evaluateDodGate`, reading from the facts. `asOpen`: a closed ticket is judged like an open one
 * (PAN-7611). The gate lets a closed ticket pass without a review or tests, because a person who closed it has decided.
 * A merge that closed it decided nothing.
 */
export function gateDepsOf(facts: CloseOutFacts, { ask, asOpen = false }: { ask?: AskGitHub; asOpen?: boolean } = {}): EvaluateDodGateDeps {
  const before = defaultEvaluateDodGateDeps;
  const fetchPr = (issueId: string) => pullRequestOf(facts, issueId);
  const readPullRequest = (issueId: string) => readPullRequestWithRetry(fetchPr, issueId);
  const verdict = { ...defaultDeps, readPullRequest };
  const issue = () => { if ('error' in facts.issue) throw new Error(facts.issue.error); return facts.issue.value; };
  const labels = () => issue().labels.map(({ name }) => name);
  const closed = () => issue().closed && !asOpen;
  /** The checks of the commits above the merge, asked for together once one of them is wanted. */
  let later: { commits: string[]; checks?: ReturnType<typeof readCheckRunsOf> } | null = null;
  const mainVerify = {
    ...defaultMainVerifyRowDeps,
    readContainingDefaultBranchCommits: async (ctx: LifecycleContext, mergeCommit: string) => {
      const commits = await defaultMainVerifyRowDeps.readContainingDefaultBranchCommits!(ctx, mergeCommit);
      later = { commits: commits.slice(0, LATER_GREEN_SCAN_LIMIT) };
      return commits;
    },
    readCheckRuns: async (ctx: LifecycleContext, commit: string) => {
      const together = later?.commits.includes(commit) && ctx.github ? await (later.checks ??= readCheckRunsOf(ctx.github, later.commits, ask)) : null;
      return known(facts.checks.get(commit) ?? together?.get(commit), () => defaultMainVerifyRowDeps.readCheckRuns(ctx, commit));
    },
    readRequiredChecks: async (ctx: LifecycleContext) => {
      // Without protection, and when it cannot be read, the project's configuration says them.
      const checks = 'value' in facts.requiredChecks ? facts.requiredChecks.value : null;
      return checks ?? configuredMainVerifyChecks(ctx);
    },
  };
  return {
    ...before,
    review: (issueId, settlement, landing) => checkReviewRow(issueId, verdict, settlement, landing),
    tests: (issueId, settlement, landing) => checkTestsRow(issueId, verdict, settlement, landing),
    verification: (issueId, settlement, landing) => checkVerificationRow(issueId, verdict, settlement, landing),
    merged: (ctx) => checkMergedRow(ctx, {
      ...defaultMergedRowDeps,
      verifyMerged: (of) => verifyBranchMergedImpl(of, { readPullRequest: fetchPr }),
      readPullRequest: async (of) => (await readPullRequest(of.issueId)) ?? {},
      readClosingPullRequest: (of) => readClosingPullRequest(of, {
        ...defaultClosingPullRequestDeps, listClosingPullRequests: (github) => known(facts.closing, () => listClosingPullRequests(github)),
      }),
    }),
    postMerge: (ctx, merged, landing) => checkPostMergeRow(ctx, merged, {
      ...defaultPostMergeRowDeps,
      // A failed read is no state, as `getAutoCloseOutCanonicalState` answers it.
      readCanonicalState: async () => ('error' in facts.issue ? null : mapGitHubStateToCanonical(closed() ? 'closed' : 'open', labels())),
      readMergedAt: async (issueId) => (await readPullRequest(issueId).catch(() => null))?.mergedAt,
    }, landing),
    mainVerify: async (ctx, commit, gathered) => settleGatheredMainVerify(ctx, commit, gathered, await checkMainVerifyRow(ctx, commit, mainVerify), mainVerify),
    trackerClosed: async () => !('error' in facts.issue) && closed(),
    openEpic: async () => !('error' in facts.issue) && !closed() && hasEpicLabel(labels()),
  };
}
