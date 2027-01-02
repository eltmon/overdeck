/**
 * Pipeline-membership gatherer: collects the durable lens signals for one
 * project (tracker issues, open PRs/MRs, branch refs, xBRIEF specs, then the
 * batched GitHub GraphQL oracles). GraphQL subprocess handling (stderr capture,
 * retry-once) lives in ./github-graphql-run.ts (PAN-3924). Never import
 * disposable-state or sync-process modules here; see the import-graph test.
 */
import { aboutRequest } from './github-quota/about.js';
import { restsOnProven } from './open-issue-list.js';
import { forgetClosedIssue, isKnownNoIssue, noteIssueStates, noteNoIssues, stillClosedIssues, stillNoIssues, type OpenIssueListing } from './known-closed-issues.js';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { MembershipUnavailableReason } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { ForgeType } from './forge.js';
import { GitHubStateUnknownError } from './pipeline-membership-batch.js';
import { isOwnRepository, type RepositoryRef } from './pr-head-repository.js';
import { backgroundExecFile } from './background-exec.js';
import { createSettledTtlPromiseCache, withConcurrencyLimit } from './concurrency.js';
import { createRefStoreMemo } from './git/ref-store-memo.js';
import { prListingActiveTtlMs } from './overdeck/pr-freshness.js';
import { listOpenGitLabMergeRequests, listGitLabMergedMergeRequestHeads, type GitLabMergeRequestRow } from './gitlab-merge-requests.js';
import { runGitHubGraphql } from './github-graphql-run.js';
import { withGitHubCaller } from './github-quota/caller-context.js';
import { isNoAnswer } from './github-quota/no-answer.js';
import { runGh } from './github-quota/run-gh.js';
import { withNetworkLane } from './network/network-call.js';
import { issueStatesPerChange, localOpenPullRequests, membershipIssues, mergedHeadsPerChange, type PullRequestRow } from './pipeline-membership-local.js';
import { hasEpicLabel } from './backlog/pickup.js';
import { STALE_PIPELINE_LABELS } from './cloister/label-reconciler.js';
import { loadConfigSync } from './config.js';
import { nextPartOfIssue } from './planning/next-part.js';
import { listSpecs } from './pan-dir/specs.js';
import type { IssueLensSignals } from './pipeline-membership.js';
import { keepsIssueRow } from './tracker/foreign-github-issues.js';
import { overdeckClosedOut } from './lifecycle/ticket-close-out.js';
import { issueHasPrefix } from './issue-id-pattern.js';
import { listRallyIssues, readRallyIssue, readUnlistedIssues, type ProjectTrackerIssueRow } from './pipeline-membership-rally.js';
import { getProjectSync, type ProjectConfig } from './projects.js';
import { requireProjectRepositories, ticketsRepositoryOf } from './projects/issues-repo.js';
import { projectStaysLocal } from './projects/stays-local.js';
import { homeOfSharedTicket, membershipIssuePrefixes, tryResolveProjectTrackerType } from './project-tracker-type.js';
import { getRepoForge, inferProjectForge } from './project-repos.js';
import { parseIssueIdFromText } from './resource-utils.js';
import { createTracker } from './tracker/factory.js';
import type { Issue, TrackerType } from './tracker/interface.js';
import { issueIdFromTrackerIssue } from './tracker/issue-id.js';
import { execFileRead } from './spawn-helper/client.js';

const GRAPHQL_ALIAS_CHUNK_SIZE = 50;
/** PAN-4264: every batched query reports its real cost to the quota ledger. */
const GRAPHQL_RATE_LIMIT_SELECTION = ' rateLimit { cost remaining resetAt limit }';

function chunksOf<T>(values: T[]): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += GRAPHQL_ALIAS_CHUNK_SIZE) {
    chunks.push(values.slice(index, index + GRAPHQL_ALIAS_CHUNK_SIZE));
  }
  return chunks;
}

export type { PullRequestRow };

interface GitHubPullRequestRow {
  number: number;
  title: string;
  html_url: string;
  state: string;
  draft?: boolean;
  head: { ref: string; repo?: RepositoryRef | null };
  base: { ref: string; repo?: RepositoryRef | null };
}

const OPEN_PR_CACHE_TTL_MS = 30_000;
// PAN-5224: 5 minutes while webhooks are healthy; a webhook invalidates it.
const cachedOpenPullRequests = createSettledTtlPromiseCache<string, PullRequestRow[]>(
  OPEN_PR_CACHE_TTL_MS,
  undefined,
  () => prListingActiveTtlMs(),
);

/** Drop one repo's open-PR snapshot, even mid-read (PAN-5224 webhook path). */
export function invalidateOpenPullRequestsSnapshot(owner: string, repo: string): void {
  cachedOpenPullRequests.invalidate(`${owner}/${repo}`.toLowerCase(), { includeInFlight: true });
}

/**
 * The repository's open PRs, without a fork's: its branch name says nothing
 * about an issue (PAN-6285). From the local GitHub state (PAN-7396), or in a
 * process without one from a short-lived listing its callers share. Rejects
 * when the PRs are not known.
 */
export async function listOpenPullRequestsSnapshot(owner: string, repo: string): Promise<PullRequestRow[]> {
  return localOpenPullRequests(owner, repo) ?? listOpenPullRequestsWithGh(owner, repo);
}

/** Asked from GitHub now, for a decision that cannot be taken back (PAN-7396). */
export function listOpenPullRequestsNow(owner: string, repo: string): Promise<PullRequestRow[]> {
  invalidateOpenPullRequestsSnapshot(owner, repo);
  return withNetworkLane('foreground', () => listOpenPullRequestsWithGh(owner, repo));
}

function listOpenPullRequestsWithGh(owner: string, repo: string): Promise<PullRequestRow[]> {
  const key = `${owner}/${repo}`.toLowerCase();
  return cachedOpenPullRequests(key, () => runGh([
    'api', '--paginate', '--slurp', `repos/${owner}/${repo}/pulls?state=open&per_page=100`,
  ], {
    caller: 'pipeline-membership', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  }).then(({ stdout }) => (JSON.parse(stdout) as GitHubPullRequestRow[][]).flat().filter((pr) => isOwnRepository(pr.head.repo, pr.base.repo)).map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state: pr.state,
    isDraft: pr.draft ?? false,
    headRefName: pr.head.ref,
    baseRefName: pr.base.ref,
  }))));
}

interface MergedHeadGraphqlResponse {
  errors?: unknown[];
  data?: {
    repository?: Record<string, {
      nodes?: Array<{ headRepository?: { name?: string; owner?: { login?: string } } | null }>;
    }>;
  };
}

export async function listMergedPullRequestHeadsBatched(
  owner: string,
  repo: string,
  heads: string[],
  runGraphql: (query: string) => Promise<string> = runGitHubGraphql,
): Promise<string[]> {
  if (heads.length === 0) return [];
  const mergedHeads: string[] = [];
  for (const headChunk of chunksOf(heads)) {
    const fields = headChunk.map((head, index) =>
      `h${index}: pullRequests(states: MERGED, headRefName: ${JSON.stringify(head)}, first: 10) { nodes { headRepository { name owner { login } } } }`);
    const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${fields.join(' ')} }${GRAPHQL_RATE_LIMIT_SELECTION} }`;
    const response = JSON.parse(await aboutRequest('branches', headChunk, () => runGraphql(query))) as MergedHeadGraphqlResponse;
    const repository = response.data?.repository;
    if (response.errors?.length || !repository) throw new Error('Incomplete merged-PR GraphQL response');
    for (let index = 0; index < headChunk.length; index++) {
      if (!Array.isArray(repository[`h${index}`]?.nodes)) throw new Error(`Missing merged-PR alias h${index}`);
    }
    const normalizedOwner = owner.toLowerCase();
    const normalizedRepo = repo.toLowerCase();
    mergedHeads.push(...headChunk.filter((_head, index) => repository[`h${index}`]?.nodes?.some((pr) =>
      pr.headRepository?.name?.toLowerCase() === normalizedRepo
      && pr.headRepository.owner?.login?.toLowerCase() === normalizedOwner)));
  }
  return mergedHeads;
}

interface IssueStateGraphqlResponse {
  errors?: Array<{ type?: string; path?: Array<string | number> }>;
  data?: { repository?: Record<string, { state?: 'OPEN' | 'CLOSED' } | null> };
}

export async function listIssueStatesBatched(
  owner: string,
  repo: string,
  numbers: number[],
  runGraphql: (query: string) => Promise<string> = runGitHubGraphql,
  /** Gets the numbers GitHub says are no issue, unlike those it merely gave no state for. */
  onNoIssues?: (numbers: number[]) => void,
): Promise<Array<{ number: number; state: 'open' | 'closed' }>> {
  if (numbers.length === 0) return [];
  const states: Array<{ number: number; state: 'open' | 'closed' }> = [];
  for (const numberChunk of chunksOf(numbers)) {
    const fields = numberChunk.map((number, index) => `i${index}: issue(number: ${number}) { state }`);
    const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${fields.join(' ')} }${GRAPHQL_RATE_LIMIT_SELECTION} }`;
    const response = JSON.parse(await aboutRequest('issues', numberChunk.map((number) => `#${number}`), () => runGraphql(query))) as IssueStateGraphqlResponse;
    const repository = response.data?.repository;
    // Per-field errors (a number that resolves to a PR or deleted issue) leave
    // usable partial data: the unresolvable alias comes back null and is skipped
    // below. Only a response with no repository data at all is fatal.
    if (!repository) throw new Error('Incomplete issue-state GraphQL response');
    for (let index = 0; index < numberChunk.length; index++) {
      const alias = `i${index}`;
      if (!Object.prototype.hasOwnProperty.call(repository, alias)) throw new Error(`Missing issue-state alias ${alias}`);
      const state = repository[alias]?.state;
      if (repository[alias] !== null && state !== 'OPEN' && state !== 'CLOSED') {
        throw new Error(`Invalid issue-state alias ${alias}`);
      }
    }
    const notFound = new Set((response.errors ?? []).flatMap((error) => (error.type === 'NOT_FOUND' && error.path?.length === 2 ? [error.path[1]] : [])));
    const noIssues = numberChunk.filter((_number, index) => repository[`i${index}`] === null && notFound.has(`i${index}`));
    if (noIssues.length > 0) onNoIssues?.(noIssues);
    states.push(...numberChunk.flatMap((number, index) => {
      const row = repository[`i${index}`];
      return row === null ? [] : [{
        number,
        state: row?.state === 'OPEN' ? 'open' as const : 'closed' as const,
      }];
    }));
  }
  return states;
}

/** PAN-5261: how long a GraphQL issue-state answer is reused across gathers. */
export const ISSUE_STATE_CACHE_TTL_MS = 30 * 60_000;

type CachedIssueState = { state: 'open' | 'closed' | null; at: number };
const issueStateCache = new Map<string, CachedIssueState>();
/** Bumped by every invalidation; a lookup stores its answer only if the key's generation did not move while it ran. */
const issueStateGeneration = new Map<string, number>();
let issueStateCacheEnabled = false;

function issueStateKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

/**
 * Turn on issue-state reuse for this process. Only a process that also runs
 * the tracker-change trigger may: the trigger drops answers that changed
 * (`invalidateCachedIssueState`). Returns a function that turns it off and
 * clears it.
 */
export function enableIssueStateCache(): () => void {
  issueStateCacheEnabled = true;
  return () => { issueStateCacheEnabled = false; issueStateCache.clear(); };
}

export function invalidateCachedIssueState(owner: string, repo: string, number: number): void {
  const key = issueStateKey(owner, repo, number);
  issueStateCache.delete(key);
  issueStateGeneration.set(key, (issueStateGeneration.get(key) ?? 0) + 1);
  forgetClosedIssue(owner, repo, number);
}

function answersFor(numbers: readonly number[], states: ReadonlyMap<number, 'open' | 'closed'>): Array<{ number: number; state: 'open' | 'closed' }> {
  return numbers.flatMap((number) => {
    const state = states.get(number);
    return state ? [{ number, state }] : [];
  });
}

/**
 * `list` for the numbers without a fresh answer; cached answers for the rest.
 * A number that is no issue is cached as null; one `list` omits for another
 * reason is not cached (PAN-7442). Before calling
 * `list`, read each missed key's generation; after it resolves, store a
 * number's answer only when that key's generation is unchanged — an
 * invalidation that landed mid-lookup means the answer may predate the
 * tracker change, so it is returned to this caller but never cached.
 * `open` (PAN-7251): the open issues of the same gather. With it a number that GitHub named closed before is not
 * asked again, see `known-closed-issues.ts`.
 */
export async function listIssueStatesCached(
  owner: string,
  repo: string,
  numbers: number[],
  list: PipelineMembershipGatherDeps['listIssueStates'],
  now: number = Date.now(),
  open?: OpenIssueListing,
): Promise<Array<{ number: number; state: 'open' | 'closed' }>> {
  if (!issueStateCacheEnabled) return list(owner, repo, numbers);

  const results = new Map<number, 'open' | 'closed'>();
  let missed: number[] = [];
  for (const number of numbers) {
    const cached = issueStateCache.get(issueStateKey(owner, repo, number));
    if (cached && now - cached.at < ISSUE_STATE_CACHE_TTL_MS) {
      if (cached.state) results.set(number, cached.state);
    } else {
      missed.push(number);
    }
  }

  if (missed.length > 0) {
    const generationsBeforeLookup = new Map(
      missed.map((number) => [number, issueStateGeneration.get(issueStateKey(owner, repo, number)) ?? 0]),
    );
    const unchanged = (number: number): boolean =>
      (issueStateGeneration.get(issueStateKey(owner, repo, number)) ?? 0) === generationsBeforeLookup.get(number);
    for (const number of stillClosedIssues(owner, repo, missed, open)) {
      results.set(number, 'closed');
      issueStateCache.set(issueStateKey(owner, repo, number), { state: 'closed', at: now });
    }
    const noIssue = stillNoIssues(owner, repo, missed, open);
    for (const number of noIssue) issueStateCache.set(issueStateKey(owner, repo, number), { state: null, at: now });
    missed = missed.filter((number) => !results.has(number) && !noIssue.has(number));
    if (missed.length === 0) return answersFor(numbers, results);
    const answers = await list(owner, repo, missed);
    const answeredByNumber = new Map(answers.map((entry) => [entry.number, entry.state]));
    for (const number of missed) {
      const key = issueStateKey(owner, repo, number);
      const state = answeredByNumber.get(number) ?? null;
      if (state) results.set(number, state);
      if (unchanged(number) && (state || isKnownNoIssue(owner, repo, number))) issueStateCache.set(key, { state, at: now });
    }
    noteIssueStates(owner, repo, answers.filter(({ number }) => unchanged(number)));
  }

  return answersFor(numbers, results);
}

/**
 * PAN-5263: heads (`owner/repo` -> branch names) a gather saw merged. A merge is
 * final, so an entry never expires and is never asked about again. Only "merged"
 * is kept: a head without a merged PR can get one later. The GitHub state store
 * cannot supply this: it does not record a PR's head repository (forks), and it
 * drops merged PRs after 7 days.
 */
const mergedHeadsSeen = new Map<string, Set<string>>();

function mergedHeadsSeenIn(owner: string, repo: string): Set<string> {
  const key = `${owner}/${repo}`.toLowerCase();
  const seen = mergedHeadsSeen.get(key) ?? new Set<string>();
  mergedHeadsSeen.set(key, seen);
  return seen;
}

/** Tests only. */
export function resetMergedHeadsSeenForTests(): void {
  mergedHeadsSeen.clear();
}

export { tryResolveProjectTrackerType };
export type { ProjectTrackerIssueRow };

function resolveProjectTrackerType(project: ProjectConfig): TrackerType {
  const trackerType = tryResolveProjectTrackerType(project);
  if (trackerType) return trackerType;
  throw new PipelineMembershipUnavailableError(
    'tracker_unconfigured',
    `Cannot resolve tracker for ${project.name}`,
  );
}

/** The prefixes whose issues belong to the project, the first one for ids built from a number (PAN-6605). */
function requireIssuePrefixes(project: ProjectConfig): [string, ...string[]] {
  const [first, ...rest] = membershipIssuePrefixes(project);
  if (first) return [first, ...rest];
  throw new PipelineMembershipUnavailableError(
    'missing_issue_prefix',
    `Missing issue_prefix for project ${project.name}`,
  );
}

const hasProjectPrefix = (issueId: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => issueHasPrefix(issueId, prefix));

async function listProjectTrackerIssues(project: ProjectConfig): Promise<ProjectTrackerIssueRow[]> {
  const trackerType = resolveProjectTrackerType(project);
  const prefixes = requireIssuePrefixes(project);
  if (trackerType === 'rally') return projectTrackerIssueRows(await listRallyIssues(project), trackerType, prefixes);
  // Linear and Jira list one team or project at a time; the others list their repository once.
  const teams = trackerType === 'linear' || trackerType === 'jira' ? prefixes : [prefixes[0]];
  const issues = await Promise.all(teams.map((team) => listTeamIssues(project, trackerType, team)));
  return projectTrackerIssueRows(issues.flat(), trackerType, prefixes);
}

function listTeamIssues(project: ProjectConfig, trackerType: TrackerType, team: string): Promise<Issue[]> {
  const trackerConfig = loadConfigSync().trackers[trackerType];
  const tracker = createTracker({
    type: trackerType,
    apiKeyEnv: trackerConfig && 'api_key_env' in trackerConfig
      ? trackerConfig.api_key_env
      : undefined,
    tokenEnv: trackerConfig && 'token_env' in trackerConfig
      ? trackerConfig.token_env
      : undefined,
    team,
    ...ticketsRepositoryOf(project),
    projectId: project.gitlab_repo,
  });
  return Effect.runPromise(tracker.listIssues({ team, includeClosed: true }));
}

/**
 * Pure row mapping for the tracker lens. GitHub's `ref` is a bare `#<n>`;
 * `issueIdFromTrackerIssue` prefixes it, so GitHub-tracked projects are no
 * longer filtered to nothing (PAN-3924).
 */
export function projectTrackerIssueRows(
  issues: readonly Issue[],
  trackerType: TrackerType,
  issuePrefixes: readonly string[],
): ProjectTrackerIssueRow[] {
  return issues.flatMap((issue) => {
    const issueId = issueIdFromTrackerIssue(issue, trackerType, issuePrefixes[0] ?? '');
    if (!hasProjectPrefix(issueId, issuePrefixes)) return [];
    return [{
      issueId,
      state: issue.state === 'closed' ? 'closed' as const : 'open' as const,
      labels: issue.labels,
    }];
  });
}

export class PipelineMembershipUnavailableError extends Error {
  public readonly reason: MembershipUnavailableReason;

  constructor(reason: MembershipUnavailableReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PipelineMembershipUnavailableError';
    this.reason = reason;
  }
}

/**
 * Forge failures where the tracker or forge gave no answer: a rate limit, a
 * 5xx, a timeout, or a network error. A bare 403 or 404 is an answer (no
 * access, no installation) and stays settled. The patterns match the messages
 * `githubApi` (`GitHub API <method> <path> failed: <status> <text>`), the
 * installation-token exchange, fetch, and the gh/glab CLIs produce.
 */
const TRANSIENT_FORGE_FAILURE_PATTERNS: readonly RegExp[] = [
  /\b(?:failed|token): (?:429|5\d\d)\b/,
  /\bHTTP (?:429|5\d\d)\b/,
  /rate limit/i,
  /timed out|\btimeout\b/i,
  /fetch failed|socket hang up|network error/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EPIPE)\b/,
];

/** PAN-3527: did this forge failure mean "ask again later" rather than "no"? */
export function isTransientForgeFailure(error: unknown): boolean {
  if (error instanceof GitHubStateUnknownError || isNoAnswer(error)) return true;
  if (error instanceof Error && error.name === 'GitHubRequestTimeoutError') return true;
  const cause = error instanceof Error && error.cause instanceof Error ? ` ${error.cause.message}` : '';
  const text = `${error instanceof Error ? error.message : String(error)}${cause}`;
  return TRANSIENT_FORGE_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

async function withUnavailableReason<T>(
  reason: MembershipUnavailableReason,
  operation: () => Promise<T>,
  context?: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PipelineMembershipUnavailableError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new PipelineMembershipUnavailableError(
      reason === 'forge_unavailable' && isTransientForgeFailure(error) ? 'forge_transient' : reason,
      context ? `${context}: ${message}` : message,
      { cause: error },
    );
  }
}

export interface PipelineMembershipGatherDeps {
  listOpenIssues(owner: string, repo: string): Promise<Array<{ number: number; labels: string[] }>>;
  listPhaseLabeledIssues(owner: string, repo: string): Promise<Array<{ number: number; state: 'open' | 'closed'; labels: string[] }>>;
  listOpenPullRequests(owner: string, repo: string): Promise<PullRequestRow[]>;
  listOpenMergeRequests(repoPath: string): Promise<GitLabMergeRequestRow[]>;
  listMergedPullRequestHeads(owner: string, repo: string, heads: string[]): Promise<string[]>;
  listMergedMergeRequestHeads(repoPath: string, heads: string[]): Promise<string[]>;
  listIssueStates(owner: string, repo: string, numbers: number[]): Promise<Array<{ number: number; state: 'open' | 'closed' }>>;
  /** Whether an issue that GitHub named closed, and that a list from `listOpenIssues` lacks, is still closed (`restsOnProven`); without it none is. */
  isOpenListComplete?(issues: ReadonlyArray<{ number: number; labels: string[] }>): boolean;
  listTrackerIssues(project: ProjectConfig): Promise<ProjectTrackerIssueRow[]>;
  /** One Rally ticket that the listing, which is bounded, did not name (PAN-6605). */
  readTrackerIssue?(issueId: string): Promise<ProjectTrackerIssueRow>;
  listSpecIssueIds(projectPath: string): Promise<string[]>;
  run(command: string, args: string[], cwd?: string): Promise<string>;
}

const RUN_LIMITS = { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 };

/** For a question about one issue, which close-out waits for: not behind the limit of the project-wide gather. */
const runDirect: PipelineMembershipGatherDeps['run'] = async (command, args, cwd) =>
  (await execFileRead(command, args, { cwd, encoding: 'utf-8', ...RUN_LIMITS })).stdout;

export const defaultGatherDeps: PipelineMembershipGatherDeps = {
  listOpenIssues: async (owner, repo) => (await membershipIssues(owner, repo)).open,
  listPhaseLabeledIssues: async (owner, repo) => (await membershipIssues(owner, repo)).phaseLabeled,
  listOpenPullRequests: listOpenPullRequestsSnapshot,
  listOpenMergeRequests: listOpenGitLabMergeRequests,
  listMergedPullRequestHeads: mergedHeadsPerChange((owner, repo, heads) => listMergedPullRequestHeadsBatched(owner, repo, heads)),
  listMergedMergeRequestHeads: listGitLabMergedMergeRequestHeads,
  listIssueStates: issueStatesPerChange((owner, repo, numbers) => listIssueStatesBatched(owner, repo, numbers, undefined, (none) => noteNoIssues(owner, repo, none))),
  isOpenListComplete: restsOnProven,
  listTrackerIssues: listProjectTrackerIssues,
  readTrackerIssue: readRallyIssue,
  listSpecIssueIds: async (projectPath) =>
    (await Effect.runPromise(listSpecs(projectPath))).map((entry) => entry.issueId),
  run: async (command, args, cwd) => (await backgroundExecFile(command, args, { cwd, ...RUN_LIMITS })).stdout,
};

function issueNumber(issueId: string): number {
  const match = issueId.match(/-(\d+)$/);
  if (!match) throw new Error(`Cannot derive GitHub issue number from ${issueId}`);
  return Number(match[1]);
}

function issueIdFromRef(ref: string, issuePrefixes: readonly string[]): string | null {
  if (!/(?:^|\/)(?:feature|strike)\//.test(ref)) return null;
  const issueId = parseIssueIdFromText(ref);
  return issueId && hasProjectPrefix(issueId, issuePrefixes) ? issueId : null;
}

export interface ProjectRepository {
  path: string;
  defaultBranch: string;
  forge: ForgeType;
  repoKey?: string;
}

export interface IssueBranchContainment {
  unmergedRefs: string[];
  mergedWorkRefs: string[];
  pointerRefs: string[];
  mergedWorkHeads?: Array<{ ref: string; head: string }>;
}

export interface BranchRefSnapshot {
  /** The branch the refs were compared with, as `resolveRepositoryDefaultBranch` found it. */
  defaultBranch: string;
  refs: string;
  unmergedRefs: string;
  firstParentShas: string;
}

export function projectRepositories(project: ProjectConfig): ProjectRepository[] {
  if (!project.workspace?.repos?.length) {
    return [{
      path: project.path,
      defaultBranch: project.workspace?.default_branch ?? 'main',
      forge: inferProjectForge(project) || 'github',
    }];
  }

  return project.workspace.repos.map((repo) => ({
    path: join(project.path, repo.path),
    defaultBranch: repo.default_branch ?? project.workspace?.default_branch ?? 'main',
    forge: getRepoForge(repo, project),
    repoKey: repo.name,
  }));
}

async function normalizeRepoPath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

async function hasGitRef(
  repoPath: string,
  branch: string,
  run: PipelineMembershipGatherDeps['run'],
): Promise<boolean> {
  const ref = branch.startsWith('origin/')
    ? `refs/remotes/${branch}`
    : `refs/heads/${branch}`;
  try {
    await run('git', ['rev-parse', '--verify', '--quiet', ref], repoPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveRepositoryDefaultBranch(
  repoPath: string,
  configured: string | undefined,
  run: PipelineMembershipGatherDeps['run'] = runDirect,
): Promise<string> {
  if (configured) {
    if (await hasGitRef(repoPath, configured, run)) return configured;
    if (await hasGitRef(repoPath, `origin/${configured}`, run)) return `origin/${configured}`;
  }

  for (const ref of ['refs/remotes/origin/HEAD', 'HEAD']) {
    try {
      const branch = (await run('git', ['symbolic-ref', '--quiet', '--short', ref], repoPath)).trim();
      if (branch && await hasGitRef(repoPath, branch, run)) return branch;
    } catch {
      // Continue to the next source of repository truth.
    }
  }

  for (const branch of ['main', 'master', 'origin/main', 'origin/master']) {
    if (await hasGitRef(repoPath, branch, run)) return branch;
  }

  throw new PipelineMembershipUnavailableError(
    'default_branch_unresolved',
    `Could not resolve default branch for repository ${repoPath} (configured: ${configured ?? 'none'})`,
  );
}

export async function snapshotBranchRefs(
  repoPath: string,
  defaultBranch: string,
  refPatterns: string[],
  run: PipelineMembershipGatherDeps['run'] = runDirect,
): Promise<BranchRefSnapshot> {
  const unavailable = () => new PipelineMembershipUnavailableError(
    'repo_unavailable',
    `Workspace repo path is not a git repository: ${repoPath}`,
  );

  let gitTopLevel: string;
  try {
    gitTopLevel = (await run('git', ['rev-parse', '--show-toplevel'], repoPath)).trim();
  } catch (error) {
    if (error instanceof PipelineMembershipUnavailableError) throw error;
    throw unavailable();
  }

  const [normalizedRepoPath, normalizedGitTopLevel] = await Promise.all([
    normalizeRepoPath(repoPath),
    normalizeRepoPath(gitTopLevel),
  ]);
  if (normalizedRepoPath !== normalizedGitTopLevel) throw unavailable();

  const resolvedDefaultBranch = await resolveRepositoryDefaultBranch(repoPath, defaultBranch, run);
  const [refs, unmergedRefs, firstParentShas] = await Promise.all([
    run('git', ['for-each-ref', '--format=%(objectname) %(refname:short)', ...refPatterns], repoPath),
    run('git', [
      'for-each-ref', `--no-merged=${resolvedDefaultBranch}`,
      '--format=%(refname:short)',
      ...refPatterns,
    ], repoPath),
    // L2-work (PAN-2887): main's first-parent line. A contained branch whose
    // tip is ON this line has zero unique commits (fresh pointer, not landed
    // work); a contained tip OFF this line arrived via a merge — positive
    // non-PR merge evidence.
    run('git', ['rev-list', '--first-parent', resolvedDefaultBranch], repoPath),
  ]);
  return { defaultBranch: resolvedDefaultBranch, refs, unmergedRefs, firstParentShas };
}

/**
 * PAN-5972: up to eight gits for each repository on every gather; now only after a branch moved. Merge
 * eligibility reads this too: the ref store is checked on every call, so its answer is no older than git's.
 * The memo watches no folder of a default branch such as `release/next`, so that answer is not kept.
 */
const projectBranchRefs = createRefStoreMemo<BranchRefSnapshot>({
  keep: ({ defaultBranch }) => !defaultBranch.replace(/^origin\//, '').includes('/'),
});

function parseBranchRefLine(line: string): { tipSha: string | null; ref: string } {
  // "<objectname> <refname:short>"; tolerate refname-only lines (legacy fixtures).
  const spaceIdx = line.indexOf(' ');
  return {
    tipSha: spaceIdx === -1 ? null : line.slice(0, spaceIdx),
    ref: spaceIdx === -1 ? line : line.slice(spaceIdx + 1),
  };
}

function classifyBranchRefLine(
  line: string,
  unmergedSet: Set<string>,
  firstParentShas: Set<string>,
): 'unmerged' | 'merged-work' | 'pointer' {
  const { tipSha, ref } = parseBranchRefLine(line);
  if (unmergedSet.has(ref)) return 'unmerged';
  if (tipSha && !firstParentShas.has(tipSha)) return 'merged-work';
  return 'pointer';
}

export async function gatherIssueBranchContainment(
  project: ProjectConfig,
  issueId: string,
  run: PipelineMembershipGatherDeps['run'] = runDirect,
): Promise<IssueBranchContainment> {
  const normalizedIssueId = issueId.toLowerCase();
  const refPatterns = [
    `refs/heads/feature/${normalizedIssueId}`,
    `refs/remotes/origin/feature/${normalizedIssueId}`,
    `refs/heads/strike/${normalizedIssueId}`,
    `refs/remotes/origin/strike/${normalizedIssueId}`,
  ];
  const snapshots = await Promise.all(projectRepositories(project).map(async (repository) => ({
    repository,
    snapshot: await snapshotBranchRefs(repository.path, repository.defaultBranch, refPatterns, run),
  })));
  const result: IssueBranchContainment = { unmergedRefs: [], mergedWorkRefs: [], pointerRefs: [], mergedWorkHeads: [] };

  for (const { repository, snapshot } of snapshots) {
    const unmergedSet = new Set(snapshot.unmergedRefs.split('\n').map((ref) => ref.trim()).filter(Boolean));
    const firstParentShas = new Set(snapshot.firstParentShas.split('\n').map((sha) => sha.trim()).filter(Boolean));
    const refLines = snapshot.refs.split('\n').map((line) => line.trim()).filter(Boolean);
    for (const line of refLines) {
      const { ref, tipSha } = parseBranchRefLine(line);
      const qualifiedRef = `${repository.path}:${ref}`;
      switch (classifyBranchRefLine(line, unmergedSet, firstParentShas)) {
        case 'unmerged':
          result.unmergedRefs.push(qualifiedRef);
          break;
        case 'merged-work':
          result.mergedWorkRefs.push(qualifiedRef);
          if (tipSha) result.mergedWorkHeads!.push({ ref: qualifiedRef, head: tipSha });
          break;
        case 'pointer':
          result.pointerRefs.push(qualifiedRef);
          break;
      }
    }
  }

  return result;
}

/**
 * Gather all durable pipeline lenses for one project in batches. Every GitHub
 * call inside is metered as caller `pipeline-membership` (non-essential, so it
 * is skipped during a pause and the gather reports `forge_transient`).
 */
export function gatherProjectLensSignals(
  project: ProjectConfig,
  deps: PipelineMembershipGatherDeps = defaultGatherDeps,
): Promise<IssueLensSignals[]> {
  return withGitHubCaller('pipeline-membership', () => gatherProjectLensSignalsMetered(project, deps));
}

async function gatherProjectLensSignalsMetered(
  project: ProjectConfig,
  deps: PipelineMembershipGatherDeps,
): Promise<IssueLensSignals[]> {
  const trackerType = resolveProjectTrackerType(project);
  const usesGitHubIssueTracker = trackerType === 'github';
  const trackerContext = `Resolved ${trackerType} tracker for ${project.name}`;

  const issuePrefixes = requireIssuePrefixes(project);

  // PAN-8020: both can have an issue 12 or a branch feature/<id>. Issues come from `tickets` only, the rest from `code`.
  const { code, tickets } = requireProjectRepositories(project);

  const repositories = projectRepositories(project);
  // PAN-8021: a project that stays on this computer has tickets, and no pull requests to ask for.
  const hasPullRequests = !projectStaysLocal(project);
  const gitlabRepos = hasPullRequests ? repositories.filter((r) => r.forge === 'gitlab') : [];
  const branchRefPatterns = [
    'refs/heads/feature/*', 'refs/remotes/origin/feature/*',
    'refs/heads/strike/*', 'refs/remotes/origin/strike/*',
  ];
  const branchSnapshots = repositories.map((repository) =>
    projectBranchRefs(repository.path, repository.defaultBranch, () =>
      snapshotBranchRefs(repository.path, repository.defaultBranch, branchRefPatterns, deps.run)));

  const [trackerIssues, openIssues, phaseLabeledIssues, openPrs, openMrs, branches, specIssueIds] = await Promise.all([
    usesGitHubIssueTracker
      ? Promise.resolve([])
      : withUnavailableReason('forge_unavailable', () => deps.listTrackerIssues(project), trackerContext),
    usesGitHubIssueTracker && tickets
      ? withUnavailableReason('forge_unavailable', () => deps.listOpenIssues(tickets.owner, tickets.repo), trackerContext)
      : Promise.resolve([]),
    usesGitHubIssueTracker && tickets
      ? withUnavailableReason('forge_unavailable', () => deps.listPhaseLabeledIssues(tickets.owner, tickets.repo), trackerContext)
      : Promise.resolve([]),
    code && hasPullRequests
      ? withUnavailableReason('forge_unavailable', () => deps.listOpenPullRequests(code.owner, code.repo))
      : Promise.resolve([]),
    !code && gitlabRepos.length > 0
      ? withUnavailableReason('forge_unavailable', () =>
          Promise.all(gitlabRepos.map((r) => deps.listOpenMergeRequests(r.path))))
      : Promise.resolve([]),
    Promise.all(branchSnapshots),
    withUnavailableReason('gather_failed', () => deps.listSpecIssueIds(project.path)),
  ]);

  const candidates = new Set<string>();
  const labelsByIssue = new Map<string, string[]>();
  const knownStateByIssue = new Map<string, 'open' | 'closed'>();
  const openPrIssues = new Set<string>();
  const mergedPrIssues = new Set<string>();
  const headRefsByIssue = new Map<string, Set<string>>();
  const branchIssues = new Set<string>();
  const unmergedBranchIssues = new Set<string>();
  const mergedBranchWorkIssues = new Set<string>();
  const specIssues = new Set(specIssueIds
    .map((id) => id.toUpperCase())
    .filter((id) => hasProjectPrefix(id, issuePrefixes)));

  for (const issue of trackerIssues) {
    const id = issue.issueId.toUpperCase();
    if (!hasProjectPrefix(id, issuePrefixes)) continue;
    labelsByIssue.set(id, issue.labels);
    knownStateByIssue.set(id, issue.state);
    if (issue.state === 'open' || STALE_PIPELINE_LABELS.some((label) => issue.labels.includes(label))) {
      candidates.add(id);
    }
  }
  for (const issue of openIssues) {
    const id = `${issuePrefixes[0]}-${issue.number}`;
    candidates.add(id);
    labelsByIssue.set(id, issue.labels);
    knownStateByIssue.set(id, 'open');
  }
  for (const issue of phaseLabeledIssues) {
    const id = `${issuePrefixes[0]}-${issue.number}`;
    candidates.add(id);
    labelsByIssue.set(id, issue.labels);
    knownStateByIssue.set(id, issue.state);
  }
  for (const pr of openPrs) {
    const id = issueIdFromRef(pr.headRefName, issuePrefixes);
    if (id) {
      candidates.add(id);
      openPrIssues.add(id);
      headRefsByIssue.set(id, new Set([...(headRefsByIssue.get(id) ?? []), pr.headRefName]));
    }
  }
  // Process GitLab open MRs (flatten from multi-repo array)
  const gitlabMrs = openMrs.flat();
  for (const mr of gitlabMrs) {
    const id = issueIdFromRef(mr.source_branch, issuePrefixes);
    if (id) {
      candidates.add(id);
      openPrIssues.add(id);
      headRefsByIssue.set(id, new Set([...(headRefsByIssue.get(id) ?? []), mr.source_branch]));
    }
  }
  for (const snapshot of branches) {
    const refLines = snapshot.refs.split('\n').map((line) => line.trim()).filter(Boolean);
    const unmerged = new Set(snapshot.unmergedRefs.split('\n').map((ref) => ref.trim()).filter(Boolean));
    const firstParentShas = new Set(snapshot.firstParentShas.split('\n').map((sha) => sha.trim()).filter(Boolean));
    for (const line of refLines) {
      const { ref } = parseBranchRefLine(line);
      const id = issueIdFromRef(ref, issuePrefixes);
      if (id) {
        candidates.add(id);
        branchIssues.add(id);
        const headRef = ref.replace(/^origin\//, '');
        headRefsByIssue.set(id, new Set([...(headRefsByIssue.get(id) ?? []), headRef]));
        const classification = classifyBranchRefLine(line, unmerged, firstParentShas);
        if (classification === 'unmerged') {
          unmergedBranchIssues.add(id);
        } else if (classification === 'merged-work') {
          mergedBranchWorkIssues.add(id);
        }
      }
    }
  }
  for (const id of specIssues) candidates.add(id);
  // PAN-7807: several projects can see a ticket of the prefix they share; only its home has it.
  for (const id of candidates) {
    const home = homeOfSharedTicket(id);
    if (home !== undefined && (home === null || getProjectSync(home.projectKey)?.path !== project.path)) candidates.delete(id);
  }

  if (usesGitHubIssueTracker && tickets) {
    const unknownIssueIds = [...candidates].filter((id) => !knownStateByIssue.has(id));
    const issueStateCandidates = unknownIssueIds.filter((id) =>
      openPrIssues.has(id) || branchIssues.has(id));
    const issueStateCandidateSet = new Set(issueStateCandidates);
    for (const id of unknownIssueIds) {
      // listOpenIssues is a complete paginated snapshot. A spec-only candidate
      // absent from it is closed (or no longer an issue), and either case resolves
      // terminal without another per-number GraphQL lookup.
      if (!issueStateCandidateSet.has(id)) candidates.delete(id);
    }
    const issueStates = issueStateCandidates.length > 0
      ? await withUnavailableReason(
          'forge_unavailable',
          () => listIssueStatesCached(tickets.owner, tickets.repo, issueStateCandidates.map(issueNumber), deps.listIssueStates, undefined,
            { numbers: openIssues.map((issue) => issue.number), restsOnProven: deps.isOpenListComplete?.(openIssues) ?? false }),
          trackerContext,
        )
      : [];
    const stateByNumber = new Map(issueStates.map((entry) => [entry.number, entry.state]));
    for (const id of issueStateCandidates) {
      const state = stateByNumber.get(issueNumber(id));
      if (state) knownStateByIssue.set(id, state);
      else candidates.delete(id);
    }
  }

  if (trackerType === 'rally' && deps.readTrackerIssue) {
    const unlisted = [...candidates].filter((id) => !knownStateByIssue.has(id) && (openPrIssues.has(id) || unmergedBranchIssues.has(id)));
    for (const issue of await readUnlistedIssues(unlisted, deps.readTrackerIssue)) {
      labelsByIssue.set(issue.issueId, issue.labels);
      knownStateByIssue.set(issue.issueId, issue.state);
    }
  }

  // PAN-3917: this used to probe a durable close-out record (L7-record lens)
  // to reclassify a tracker-closed issue with a still-open PR from zombie_pr
  // to clean_terminal — "the record confirms durable closure intent, the PR
  // is just residue." That record is gone with the record plane, and there
  // is no tracker/git signal that distinguishes deliberate closure from any
  // other closed-with-dangling-PR case, so every such issue now resolves
  // zombie_pr (pipeline-membership.ts) — visible and actionable, which is
  // the safe default now that pr-residue.ts closes residue PRs at
  // close-out time instead of leaving them for later reconciliation.

  // Closed issues resolve terminal regardless of merged-PR history (unless a PR
  // is still open, already captured above), so only open candidates need the
  // expensive merged-head oracle. This keeps historical refs/specs out of the
  // GraphQL/GitLab fan-out without changing membership semantics.
  const openCandidates = [...candidates].filter((id) => knownStateByIssue.get(id) === 'open');
  const possibleHeads = (id: string): string[] => [...new Set([
    ...(headRefsByIssue.get(id) ?? []),
    `feature/${id.toLowerCase()}`,
    `strike/${id.toLowerCase()}`,
  ])];

  if (code && hasPullRequests) {
    // PAN-5263: GitHub is asked per head, and most open issues are backlog that
    // was never started. Ask only about an issue with evidence of work: a branch
    // or open PR (a workspace always has its branch), a spec, or a label the
    // pipeline reads. A head already seen merged is not asked about again.
    const mergedHeads = mergedHeadsSeenIn(code.owner, code.repo);
    const isMerged = (id: string) => possibleHeads(id).some((head) => mergedHeads.has(head));
    const hasWorkEvidence = (id: string) => {
      const labels = labelsByIssue.get(id) ?? [];
      return headRefsByIssue.has(id) || specIssues.has(id) || labels.includes('ready') || hasEpicLabel(labels)
        || STALE_PIPELINE_LABELS.some((label) => labels.includes(label));
    };
    const headsToAsk = openCandidates.filter((id) => hasWorkEvidence(id) && !isMerged(id)).flatMap(possibleHeads);
    const newlyMerged = await withUnavailableReason(
      'forge_unavailable',
      () => deps.listMergedPullRequestHeads(code.owner, code.repo, headsToAsk),
    );
    for (const head of newlyMerged) mergedHeads.add(head);
    for (const id of openCandidates) if (isMerged(id)) mergedPrIssues.add(id);
  } else if (gitlabRepos.length > 0) {
    const candidateHeads = openCandidates.flatMap(possibleHeads);
    // Query merged MRs from all GitLab repos with global concurrency limit (max 5 parallel queries).
    // One call per repo carrying every candidate head — passing [head] instead
    // cost one glab subprocess per (repo × head), which stalled the refresh and
    // failed it outright somewhere in the fan-out every cycle (PAN-3267).
    const allMergedHeads = await withConcurrencyLimit(
      gitlabRepos.map((repo) => () =>
        withUnavailableReason('forge_unavailable', () =>
          deps.listMergedMergeRequestHeads(repo.path, candidateHeads),
        ),
      ),
      5, // Global limit of 5 concurrent glab queries across all repos
    );
    const mergedHeads = new Set(allMergedHeads.flat());
    for (const id of openCandidates) {
      if (possibleHeads(id).some((head) => mergedHeads.has(head))) mergedPrIssues.add(id);
    }
  }

  return [...candidates].sort().map((id) => ({
    issueId: id,
    issueOpen: knownStateByIssue.get(id) === 'open',
    hasOpenPr: openPrIssues.has(id),
    hasMergedPr: mergedPrIssues.has(id),
    hasConventionBranch: branchIssues.has(id),
    branchUnmerged: unmergedBranchIssues.has(id),
    hasMergedBranchWork: mergedBranchWorkIssues.has(id),
    phaseLabel: STALE_PIPELINE_LABELS.find((label) => labelsByIssue.get(id)?.includes(label)) ?? null,
    hasXbriefSpec: specIssues.has(id),
    explicitlyReady: labelsByIssue.get(id)?.includes('ready') ?? false,
    ...(hasEpicLabel(labelsByIssue.get(id)) ? { isEpic: true } : {}),
    ...(mergedPrIssues.has(id) && nextPartOfIssue(id) ? { nextPart: true } : {}),
    // PAN-7108: the one status-owner policy, never this file's own trackerType (D-3).
    // mergedPrIssues alone (no unmergedBranchIssues guard) is deliberate: the
    // default merge method is squash, which leaves the feature branch's own
    // commits forever unreachable from the target even though the PR that
    // carried them landed, and close_out.delete_feature_branch defaults to
    // false, so that ref stays listed as "unmerged" for as long as it exists.
    // Guarding this disjunct the same way as mergedBranchWorkIssues (tried in
    // an earlier cycle, reverted — CodeRabbit thread 5039870514 vs the review's
    // squash-merge blocker) reads every ordinary squash-merged, kept-branch
    // ticket as still open. Work that genuinely resumes creates a workspace,
    // which already makes overdeckClosedOut false on its own; a push with no
    // workspace and no new PR is the one gap this leaves, and it is narrow.
    // PAN-7293: the same for a ticket whose GitHub number is something else, closed out in Overdeck only.
    ...(keepsIssueRow(id)
      && (mergedPrIssues.has(id) || (mergedBranchWorkIssues.has(id) && !unmergedBranchIssues.has(id)))
      && overdeckClosedOut(project.path, id)
      ? { ticketClosedOut: true }
      : {}),
  }));
}

export const PIPELINE_PROJECT_CONCURRENCY = 3;

export async function mapPipelineProjects<T>(
  projects: ProjectConfig[],
  operation: (project: ProjectConfig) => Promise<T>,
): Promise<Array<{ project: ProjectConfig; value?: T; error?: unknown }>> {
  return withConcurrencyLimit(projects.map((project) => async () => {
    try {
      return { project, value: await operation(project) };
    } catch (error) {
      return { project, error };
    }
  }), PIPELINE_PROJECT_CONCURRENCY);
}

export async function gatherProjectLensSignalsForProjects(
  projects: ProjectConfig[],
  gather: (project: ProjectConfig) => Promise<IssueLensSignals[]> = gatherProjectLensSignals,
): Promise<Array<{ project: ProjectConfig; signals?: IssueLensSignals[]; error?: unknown }>> {
  return (await mapPipelineProjects(projects, gather)).map(({ project, value, error }) => ({
    project, signals: value, error,
  }));
}
