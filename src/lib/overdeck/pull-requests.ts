
import { isAdvisoryCheckName } from '../advisory-checks.js';
import { githubPrLookupSource, lookupPullRequestForBranch, type ListBranchPullRequests } from '../github-pr-lookup.js';
import { runGh } from '../github-quota/run-gh.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { adoptedHomePullRequest, reviewBranchFor } from '../workspace-manager/issue-members.js';
import {
  getCachedIssuePrTabResponse,
  getIssuePrTabCacheGeneration,
  setCachedIssuePrTabResponse,
} from '../../dashboard/server/services/pr-tab-cache.js';

const GH_PR_VIEW_FIELDS = [
  'number',
  'title',
  'url',
  'state',
  'isDraft',
  'baseRefName',
  'headRefName',
  'headRefOid',
  'author',
  'createdAt',
  'updatedAt',
  'reviewDecision',
  'reviewRequests',
  'statusCheckRollup',
  'additions',
  'deletions',
  'changedFiles',
  'files',
  'labels',
  'mergeable',
  'mergedAt',
  'mergeCommit',
  // PAN-5979: the closed-issue reaper refuses a PR from a fork.
  'isCrossRepository',
  'body',
  // PAN-3917 follow-up: on a single-account install GitHub refuses a review on
  // your own PR, so the verdict arrives as a marker comment and `pr-facts`
  // reads it back — dated against the head commit so a stale approval cannot
  // merge newer code. Both fields ride the one `gh pr view` we already run.
  'comments',
  'commits',
].join(',');

export interface IssuePullRequestData {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid?: string;
  author: { login?: string; name?: string } | null;
  createdAt: string;
  updatedAt: string;
  reviewDecision: string | null;
  reviewRequests: Array<{ login?: string; name?: string; __typename?: string }>;
  statusCheckRollup: Array<{
    name?: string;
    /** A commit status's context (StatusContext rows carry no `name`). */
    context?: string;
    /** A commit status's details link (StatusContext). */
    targetUrl?: string;
    state?: string;
    conclusion?: string;
    status?: string;
    detailsUrl?: string;
    workflowName?: string;
    startedAt?: string;
    completedAt?: string;
    __typename?: string;
  }>;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: Array<{ path: string; additions: number; deletions: number }>;
  labels: Array<{ name?: string; color?: string }>;
  mergeable: string | null;
  mergedAt?: string;
  mergeCommit?: { oid?: string } | string | null;
  /** True when the head branch lives in another repository (a fork). */
  isCrossRepository?: boolean;
  body: string;
  /** Optional: absent from the many fixtures that predate the verdict marker. */
  comments?: Array<{
    /** The comment's GraphQL node id (`IC_…`), by which its author's account type is read. */
    id?: string;
    body?: string;
    createdAt?: string;
    /** `__typename` is never from `gh pr view`; `pr-facts` adds it where the trust rule needs it. */
    author?: { login?: string; __typename?: string | null } | null;
    /** GitHub's `OWNER` / `MEMBER` / `COLLABORATOR` / `CONTRIBUTOR` / `NONE` / …. */
    authorAssociation?: string;
  }>;
  commits?: Array<{ oid?: string; committedDate?: string; authoredDate?: string }>;
}

export interface CommitCheckRuns {
  total: number;
  names: string[];
  successful: string[];
  failed: string[];
  pending: string[];
}

export async function fetchCommitCheckRuns(
  owner: string,
  repo: string,
  commit: string,
): Promise<CommitCheckRuns> {
  const { stdout } = await runGh(
    ['api', `repos/${owner}/${repo}/commits/${encodeURIComponent(commit)}/check-runs?per_page=100`,
      '-H', 'Accept: application/vnd.github+json'],
    { caller: 'lifecycle', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  const payload = JSON.parse(stdout) as { check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }> };
  const runs = payload.check_runs ?? [];
  const names = runs.map(run => run.name ?? 'unnamed check');
  return {
    total: runs.length,
    names,
    successful: runs
      .filter(run => run.status === 'completed' && run.conclusion === 'success')
      .map(run => run.name ?? 'unnamed check'),
    failed: runs
      .filter(run => run.conclusion != null && !['success', 'skipped', 'neutral'].includes(run.conclusion))
      .map(run => run.name ?? 'unnamed check'),
    pending: runs
      .filter(run => run.status !== 'completed')
      .map(run => run.name ?? 'unnamed check'),
  };
}

/**
 * Branch protection is the source of truth when present. Repositories without
 * protection return 404, so callers must supply their configured fallback.
 */
export async function fetchRequiredStatusChecks(
  owner: string,
  repo: string,
  branch: string,
  fallback: string[],
): Promise<string[]> {
  try {
    const { stdout } = await runGh(
      [
        'api',
        `repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
        '-H',
        'Accept: application/vnd.github+json',
      ],
      { caller: 'lifecycle', timeout: 15000, maxBuffer: 1024 * 1024 },
    );
    const payload = JSON.parse(stdout) as { contexts?: unknown };
    if (
      Array.isArray(payload.contexts)
      && payload.contexts.length > 0
      && payload.contexts.every(context => typeof context === 'string')
    ) {
      return payload.contexts;
    }
  } catch {
    // Unprotected branches and unavailable branch-protection reads use config.
  }
  return fallback;
}

export interface IssuePrEndpointResponse {
  issueId: string;
  pr: IssuePullRequestData | null;
  error?: string;
}

export interface IssuePrDiffEndpointResponse {
  issueId: string;
  diff: string | null;
  error?: string;
}

export interface IssuePrDetailsResponse extends IssuePrEndpointResponse {
  diff: string | null;
}

/** The issue's pull request among the one of each of its branches, in their order: open, then the newest merge, then closed. */
export function chooseAmongBranches<T extends { state: string; mergedAt: string | null }>(candidates: readonly T[]): T | null {
  const rank = (state: string) => state === 'OPEN' ? 0 : state === 'MERGED' ? 1 : 2;
  return [...candidates].sort((a, b) => {
    const rankDifference = rank(a.state) - rank(b.state);
    if (rankDifference !== 0) return rankDifference;
    if (a.state === 'MERGED' && b.state === 'MERGED') {
      return (Date.parse(b.mergedAt ?? '') || 0) - (Date.parse(a.mergedAt ?? '') || 0);
    }
    return 0;
  })[0] ?? null;
}

async function resolveIssuePullRequestRef(issueId: string, preferBranch?: string, list?: ListBranchPullRequests): Promise<
  | { issueId: string; repoArg: string; prNumber: string }
  | { issueId: string; repoArg: null; prNumber: null; error?: string }
> {
  const upper = issueId.toUpperCase();
  // PAN-5152: a Jira issue's PRs still live in its project's github_repo.
  const githubCheck = resolveGitHubPullRequestRepo(issueId);
  if (!githubCheck) {
    return { issueId: upper, repoArg: null, prNumber: null };
  }
  const repoArg = `${githubCheck.owner}/${githubCheck.repo}`;

  // PAN-7123: an adopted home IS one PR, on its own branch. A PR on feature/<id> never stands in for it.
  const adopted = adoptedHomePullRequest(issueId);
  if (adopted !== null) return { issueId: upper, repoArg, prNumber: String(adopted) };

  // A strike lands from strike/<id>, a normal work item from feature/<id>.
  // Probe feature/ first and strike/ second, then rank OPEN above MERGED above
  // every other state. Among merged candidates, prefer the most recent merge.
  // This keeps active feature PRs stable while allowing a merged strike PR to
  // supersede a closed feature PR during close-out (PAN-2883).
  // #4016: a caller landing a specific branch (a strike) probes that branch
  // first, so an open feature PR cannot stand in for the strike PR.
  // PAN-6442: an OPEN first candidate ends the probe (nothing outranks it);
  // otherwise the remaining candidates are probed in parallel and ranked.
  // PAN-7003: an issue reviewed from an external worktree has its PR on that worktree's branch.
  const defaultCandidates = [...new Set([
    reviewBranchFor(issueId),
    `feature/${issueId.toLowerCase()}`,
    `strike/${issueId.toLowerCase()}`,
  ])];
  const branchCandidates = preferBranch
    ? [preferBranch, ...defaultCandidates.filter((branch) => branch !== preferBranch)]
    : defaultCandidates;

  try {
    const first = await lookupPullRequestForBranch(githubCheck.owner, githubCheck.repo, branchCandidates[0]!, list);
    if (first?.state === 'OPEN') return { issueId: upper, repoArg, prNumber: String(first.number) };
    const rest = await Promise.all(branchCandidates.slice(1).map((branch) => lookupPullRequestForBranch(githubCheck.owner, githubCheck.repo, branch, list)));
    const candidates = [first, ...rest].filter((pr): pr is NonNullable<typeof pr> => pr !== null);
    const chosen = chooseAmongBranches(candidates);
    if (!chosen) return { issueId: upper, repoArg: null, prNumber: null };
    return { issueId: upper, repoArg, prNumber: String(chosen.number) };
  } catch (err: any) {
    return { issueId: upper, repoArg: null, prNumber: null, error: `${githubPrLookupSource()} failed: ${err.message}` };
  }
}

async function fetchIssuePullRequestFromRef(
  prRef: Awaited<ReturnType<typeof resolveIssuePullRequestRef>>,
): Promise<IssuePrEndpointResponse> {
  if (!prRef.repoArg || !prRef.prNumber) {
    return { issueId: prRef.issueId, pr: null, error: (prRef as { error?: string }).error};
  }

  try {
    const { stdout } = await runGh(
      [
        'pr', 'view', prRef.prNumber,
        '--repo', prRef.repoArg,
        '--json', GH_PR_VIEW_FIELDS,
      ],
      { fallbackCaller: 'pr-facts', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
    );
    return {
      issueId: prRef.issueId,
      pr: JSON.parse(stdout) as IssuePullRequestData,
    };
  } catch (err: any) {
    return { issueId: prRef.issueId, pr: null, error: `gh pr view failed: ${err.message}` };
  }
}

/** PAN-5638: one PR by repository and number (a polyrepo member's PR). Never cached. */
export function fetchPullRequestByNumber(issueId: string, repoArg: string, prNumber: number): Promise<IssuePrEndpointResponse> {
  return fetchIssuePullRequestFromRef({ issueId: issueId.toUpperCase(), repoArg, prNumber: String(prNumber) });
}

export async function fetchIssuePullRequest(
  issueId: string,
  options: { preferBranch?: string; listPullRequests?: ListBranchPullRequests } = {},
): Promise<IssuePrEndpointResponse> {
  // A branch-specific read is not the PR tab's answer: never serve or store it.
  if (options.preferBranch) {
    return fetchIssuePullRequestFromRef(await resolveIssuePullRequestRef(issueId, options.preferBranch, options.listPullRequests));
  }
  const generation = getIssuePrTabCacheGeneration(issueId);
  const cached = getCachedIssuePrTabResponse<IssuePrEndpointResponse>('pr', issueId, generation);
  if (cached) return cached;

  const prRef = await resolveIssuePullRequestRef(issueId, undefined, options.listPullRequests);
  const result = await fetchIssuePullRequestFromRef(prRef);
  // PAN-4821: a failed read is not an answer. Caching it served the same
  // failure to every later reader for a minute, so close-out read it as "no PR".
  if (!result.error) setCachedIssuePrTabResponse('pr', issueId, generation, result);
  return result;
}

async function fetchIssuePullRequestDiffFromRef(
  prRef: Awaited<ReturnType<typeof resolveIssuePullRequestRef>>,
): Promise<IssuePrDiffEndpointResponse> {
  if (!prRef.repoArg || !prRef.prNumber) {
    return { issueId: prRef.issueId, diff: null, error: (prRef as { error?: string }).error};
  }

  try {
    const { stdout } = await runGh(
      [
        'pr', 'diff', prRef.prNumber,
        '--repo', prRef.repoArg,
        '--patch',
      ],
      { fallbackCaller: 'pr-facts', timeout: 30000, maxBuffer: 16 * 1024 * 1024 },
    );
    return { issueId: prRef.issueId, diff: stdout };
  } catch (err: any) {
    return { issueId: prRef.issueId, diff: null, error: `gh pr diff failed: ${err.message}` };
  }
}

export async function fetchIssuePullRequestDiff(issueId: string): Promise<IssuePrDiffEndpointResponse> {
  const prRef = await resolveIssuePullRequestRef(issueId);
  return fetchIssuePullRequestDiffFromRef(prRef);
}

export async function fetchIssuePullRequestDetails(issueId: string): Promise<IssuePrDetailsResponse> {
  const prRef = await resolveIssuePullRequestRef(issueId);
  if (!prRef.repoArg || !prRef.prNumber) {
    return { issueId: prRef.issueId, pr: null, diff: null, error: (prRef as { error?: string }).error};
  }

  const [prResult, diffResult] = await Promise.all([
    fetchIssuePullRequestFromRef(prRef),
    fetchIssuePullRequestDiffFromRef(prRef),
  ]);

  return {
    issueId: prRef.issueId,
    pr: prResult.pr,
    diff: diffResult.diff,
    error: prResult.error ?? diffResult.error,
  };
}

type CheckRunConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'startup_failure' | null;
type CheckRunStatus = 'queued' | 'in_progress' | 'completed' | 'requested' | 'pending' | 'waiting' | string;

export interface IssueCheckRun {
  id: number;
  name: string;
  status: CheckRunStatus;
  conclusion: CheckRunConclusion;
  startedAt?: string | null;
  completedAt?: string | null;
  detailsUrl?: string | null;
  htmlUrl?: string | null;
  app?: string | null;
  workflowName?: string | null;
}

export interface IssueCheckRunsSummary {
  total: number;
  passed: number;
  failed: number;
  running: number;
  skipped: number;
  pending: number;
  cancelled: number;
}

export interface IssueCheckRunsResponse {
  issueId: string;
  pr: Pick<IssuePullRequestData, 'number' | 'url' | 'headRefName' | 'headRefOid' | 'mergeable' | 'statusCheckRollup'> | null;
  checkRuns: IssueCheckRun[];
  summary: IssueCheckRunsSummary;
  error?: string;
}

function emptyCheckRunsSummary(): IssueCheckRunsSummary {
  return { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, pending: 0, cancelled: 0 };
}

export function summarizeCheckRuns(checkRuns: IssueCheckRun[]): IssueCheckRunsSummary {
  const summary = emptyCheckRunsSummary();
  summary.total = checkRuns.length;
  for (const run of checkRuns) {
    const status = (run.status || '').toLowerCase();
    const conclusion = (run.conclusion || '').toLowerCase();
    // PAN-7425: an advisory check that did not pass is no failure, whatever it says.
    if (isAdvisoryCheckName(run.name) && status === 'completed' && !['success', 'neutral'].includes(conclusion)) {
      summary.skipped += 1;
      continue;
    }
    if (status !== 'completed') {
      if (status === 'in_progress') summary.running += 1;
      else summary.pending += 1;
      continue;
    }
    if (conclusion === 'success' || conclusion === 'neutral') summary.passed += 1;
    else if (conclusion === 'skipped') summary.skipped += 1;
    else if (conclusion === 'cancelled') summary.cancelled += 1;
    else if (conclusion) summary.failed += 1;
    else summary.pending += 1;
  }
  return summary;
}

function normalizeCheckRun(raw: any): IssueCheckRun {
  return {
    id: Number(raw.id ?? 0),
    name: String(raw.name ?? raw.workflow_name ?? 'Unnamed check'),
    status: String(raw.status ?? 'pending'),
    conclusion: (raw.conclusion ?? null) as CheckRunConclusion,
    startedAt: raw.started_at ?? null,
    completedAt: raw.completed_at ?? null,
    detailsUrl: raw.details_url ?? null,
    htmlUrl: raw.html_url ?? null,
    app: typeof raw.app?.name === 'string' ? raw.app.name : null,
    workflowName: typeof raw.workflow_name === 'string' ? raw.workflow_name : null,
  };
}

export async function fetchIssueCheckRuns(issueId: string): Promise<IssueCheckRunsResponse> {
  const prRef = await resolveIssuePullRequestRef(issueId);
  if (!prRef.repoArg || !prRef.prNumber) {
    return {
      issueId: prRef.issueId,
      pr: null,
      checkRuns: [],
      summary: emptyCheckRunsSummary(),
      error: (prRef as { error?: string }).error,
    };
  }

  const prResult = await fetchIssuePullRequestFromRef(prRef);
  if (!prResult.pr) {
    return {
      issueId: prRef.issueId,
      pr: null,
      checkRuns: [],
      summary: emptyCheckRunsSummary(),
      error: prResult.error,
    };
  }

  const pr = prResult.pr;
  const [defaultOwner, defaultRepo] = prRef.repoArg.split('/');
  const repoOwner = defaultOwner ?? '';
  const repoName = defaultRepo ?? '';
  const checkRef = pr.headRefOid || pr.headRefName || `feature/${issueId.toLowerCase()}`;

  try {
    const { stdout } = await runGh(
      [
        'api',
        `repos/${repoOwner}/${repoName}/commits/${encodeURIComponent(checkRef)}/check-runs?per_page=100`,
        '-H',
        'Accept: application/vnd.github+json',
      ],
      { fallbackCaller: 'pr-facts', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
    );
    const payload = JSON.parse(stdout) as { check_runs?: any[] };
    const checkRuns = (payload.check_runs ?? []).map(normalizeCheckRun);
    return {
      issueId: prRef.issueId,
      pr: {
        number: pr.number,
        url: pr.url,
        headRefName: pr.headRefName,
        headRefOid: pr.headRefOid,
        mergeable: pr.mergeable,
        statusCheckRollup: pr.statusCheckRollup,
      },
      checkRuns,
      summary: summarizeCheckRuns(checkRuns),
    };
  } catch (err: any) {
    return {
      issueId: prRef.issueId,
      pr: {
        number: pr.number,
        url: pr.url,
        headRefName: pr.headRefName,
        headRefOid: pr.headRefOid,
        mergeable: pr.mergeable,
        statusCheckRollup: pr.statusCheckRollup,
      },
      checkRuns: [],
      summary: emptyCheckRunsSummary(),
      error: `gh api check-runs failed: ${err.message}`,
    };
  }
}
