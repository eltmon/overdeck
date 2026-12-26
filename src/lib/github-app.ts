/**
 * GitHub App Integration (PAN-536)
 *
 * Generates short-lived installation access tokens for the Overdeck GitHub App.
 * Agents push via HTTPS with these tokens instead of the user's SSH key, so commits
 * show as the App's bot (`<app-slug>[bot]`, e.g. `overdeck-agent[bot]`) with a verified badge.
 *
 * PAN-5153: tokens are minted per installation. A repository's App REST calls
 * use the token of the installation that covers it, found by
 * github-app-installations.ts; credentials and the token memo live in
 * github-app-auth.ts. A repository the App is not installed on gets no status
 * and no workspace token here; Overdeck acts as the gh user there.
 *
 * Credentials stored at: ~/.overdeck/github-app/
 *   - app-id, private-key.pem, installation-id, app-slug
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { Effect } from 'effect';
import { hostGitEnv } from './git/folder-git.js';
import { GitHubApiError, ConfigError, FsError } from './errors.js';
import { ensureBotCredentialFile, resolveWorkspaceRemote } from './github-credentials.js';
import { withConcurrencyLimit } from './concurrency.js';
import { isAdvisoryCheckName } from './advisory-checks.js';
import { withDefaultGitHubCaller, withGitHubCaller } from './github-quota/caller-context.js';
import { gitHubFetch, isWriteMethod } from './github-quota/github-door.js';
import { appAuthFetch, appRestFetch, appRestLine, beginAppRestCall, finishAppRestCall } from './github-quota/rest-meter.js';
import { withNetworkLane } from './network/network-call.js';
import { runGh } from './github-quota/run-gh.js';
import { isOwnRepository, type RepositoryRef } from './pr-head-repository.js';
import { accessSatisfies, permissionsFor } from './github-app-requirements.js';
import {
  APP_DIR,
  generateAppJwt,
  generateInstallationTokenBody,
  isGitHubAppConfigured,
  loadGitHubAppConfig,
  withGitHubTimeout,
  type GitHubAppConfig,
  type InstallationToken,
} from './github-app-auth.js';
import {
  appCoversRepo,
  getRepoInstallationToken,
  installationTokenForApiPath,
} from './github-app-installations.js';

export {
  GITHUB_API_TIMEOUT_MS,
  GitHubRequestTimeoutError,
  isGitHubAppConfigured,
  loadGitHubAppConfig,
  resetInstallationTokenCacheForTests,
  type GitHubAppConfig,
  type InstallationToken,
} from './github-app-auth.js';

const execAsync = promisify(exec);

/**
 * Detects the GitHub App 403 "Resource not accessible by integration" error
 * thrown when the installation lacks a required permission (e.g.
 * contents:write or pull_requests:write) for the merge endpoint.
 */
export function isIntegrationPermissionError(message: string): boolean {
  return (
    message.includes('403') &&
    message.includes('Resource not accessible by integration')
  );
}

export interface GitHubPullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export interface GitHubPullRequestState extends GitHubPullRequestRef {
  url?: string;
  state: 'OPEN' | 'CLOSED';
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  draft: boolean;
  headSha: string;
  headRef: string;
  baseBranch: string;
  checksPending: boolean;
  checksFailed: boolean;
  mergedAt?: string;
}

export interface GitHubPullRequestForHead {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  mergeCommit: string | null;
  updatedAt: string | null;
  url?: string;
  /** PAN-5851: the PR's head commit, so a follow-up PR can be told from the merged one. */
  headSha?: string | null;
}

export interface GitHubIssueState {
  state: 'open' | 'closed';
}

export interface GitHubOpenIssueLabels {
  number: number;
  labels: string[];
}

export interface GitHubIssueLabels extends GitHubOpenIssueLabels {
  state: 'open' | 'closed';
}

export type GitHubCiCheckRunsVerdict = 'green' | 'pending' | 'red';

export interface GitHubCiCheckRunSummary {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl?: string;
}

export interface GitHubCiCheckRunsState {
  verdict: GitHubCiCheckRunsVerdict;
  green: boolean;
  pending: boolean;
  failed: boolean;
  total: number;
  successCount: number;
  pendingCount: number;
  failedCount: number;
  checkRuns: GitHubCiCheckRunSummary[];
  successfulRuns: GitHubCiCheckRunSummary[];
  pendingRuns: GitHubCiCheckRunSummary[];
  failedRuns: GitHubCiCheckRunSummary[];
}

export type MergeBackendStatus = {
  available: boolean;
  mode: 'app' | 'gh-cli' | 'none';
  detail: string;
};

export interface MergeBackendStatusDeps {
  isConfigured?: () => boolean;
  checkGhAuth?: () => Promise<boolean>;
}

export type AppCanMergeResult = {
  configured: boolean;
  canMerge?: boolean;
  missing?: string[];
  detail: string;
};

export interface VerifyAppCanMergeDeps {
  isConfigured?: () => boolean;
  generateToken?: () => Promise<InstallationToken>;
}

/**
 * Verify the configured GitHub App installation has the permissions required
 * to merge pull requests via the API.
 */
export async function verifyAppCanMerge(
  deps: VerifyAppCanMergeDeps = {}
): Promise<AppCanMergeResult> {
  const isConfigured = deps.isConfigured ?? isGitHubAppConfigured;
  if (!isConfigured()) {
    return { configured: false, detail: 'GitHub App is not configured' };
  }

  const generateToken = deps.generateToken ?? (async () =>
    Effect.runPromise(generateInstallationToken()));

  const token = await generateToken();
  const permissions = token.permissions ?? {};
  const missing = permissionsFor('merge')
    .filter(({ name, access }) => !accessSatisfies(permissions[name], access))
    .map(({ name, access }) => `${name}:${access}`);

  if (missing.length === 0) {
    return {
      configured: true,
      canMerge: true,
      missing: [],
      detail: 'GitHub App installation has merge permissions',
    };
  }

  return {
    configured: true,
    canMerge: false,
    missing,
    detail: `GitHub App installation is missing required permissions: ${missing.join(', ')}`,
  };
}

type GitHubCheckRunApiResponse = {
  check_runs?: Array<{
    id?: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    html_url?: string;
  }>;
};

async function defaultCheckGhAuth(): Promise<boolean> {
  try {
    await runGh(['auth', 'status'], { fallbackCaller: 'merge', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function getMergeBackendStatus(deps: MergeBackendStatusDeps = {}): Promise<MergeBackendStatus> {
  const isConfigured = deps.isConfigured ?? isGitHubAppConfigured;
  if (isConfigured()) {
    return {
      available: true,
      mode: 'app',
      detail: 'GitHub App credentials are configured',
    };
  }

  const checkGhAuth = deps.checkGhAuth ?? defaultCheckGhAuth;
  if (await checkGhAuth()) {
    return {
      available: true,
      mode: 'gh-cli',
      detail: 'gh CLI is authenticated',
    };
  }

  return {
    available: false,
    mode: 'none',
    detail: 'No GitHub App credentials or gh CLI authentication found',
  };
}

async function githubApiWithToken<T>(
  token: string,
  path: string,
  init: RequestInit = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ data: T; headers: Headers; status: number }> {
  const quotaCall = beginAppRestCall(path, init.method);
  return withGitHubTimeout(`${init.method || 'GET'} ${path}`, async (signal) => {
    const response = await gitHubFetch(fetch, `https://api.github.com${path}`, {
      ...init,
      headers: {
        'Authorization': `token ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'overdeck',
        ...extraHeaders,
        ...(init.headers || {}),
      },
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      await finishAppRestCall(quotaCall, response, text);
      throw new Error(`GitHub API ${init.method || 'GET'} ${path} failed: ${response.status} ${text}`);
    }
    await finishAppRestCall(quotaCall, response);

    const data = response.status === 204 ? undefined as T : await response.json() as T;
    return { data, headers: response.headers, status: response.status };
  }, { caller: quotaCall.caller, ledger: appRestLine(quotaCall) });
}

/** The token a write needs is fetched ahead of background work too, or low-data mode would drop the write (PAN-7396). */
const forWrite = <T>(run: () => Promise<T>): Promise<T> => withNetworkLane('foreground', run);

/** PAN-4264: the App installation's `/rate_limit` (free; recorded at cost 0). */
export function getAppRateLimit(): Promise<unknown> {
  return withDefaultGitHubCaller('quota-sampler', () => githubApi<unknown>('/rate_limit'));
}

export async function githubApi<T>(
  path: string,
  init: RequestInit = {},
  extraHeaders: Record<string, string> = {}
): Promise<T> {
  const readToken = () => installationTokenForApiPath(path);
  const token = await (isWriteMethod(init.method) ? forWrite(readToken) : readToken());
  const { data } = await githubApiWithToken<T>(token, path, init, extraHeaders);
  return data;
}

function withPerPage(path: string, perPage: number): string {
  const [pathname, query = ''] = path.split('?');
  const params = new URLSearchParams(query);
  if (!params.has('per_page')) params.set('per_page', String(perPage));
  return `${pathname}?${params.toString()}`;
}

function nextPathFromLinkHeader(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = linkHeader.split(',').map(part => part.trim()).find(part => part.endsWith('rel="next"'))?.match(/^<([^>]+)>/);
  if (!match) return null;
  const url = new URL(match[1]);
  if (url.hostname !== 'api.github.com') return null;
  return `${url.pathname}${url.search}`;
}

async function githubApiAllCheckRunPages(path: string): Promise<NonNullable<GitHubCheckRunApiResponse['check_runs']>> {
  const token = await installationTokenForApiPath(path);
  const allRuns: NonNullable<GitHubCheckRunApiResponse['check_runs']> = [];
  let nextPath: string | null = withPerPage(path, 100);

  while (nextPath) {
    const { data, headers } = await githubApiWithToken<GitHubCheckRunApiResponse>(token, nextPath);
    allRuns.push(...(data.check_runs || []));
    nextPath = nextPathFromLinkHeader(headers.get('link'));
  }

  return allRuns;
}

export async function githubApiAllPages<T>(path: string): Promise<T[]> {
  const token = await installationTokenForApiPath(path);
  const allItems: T[] = [];
  let nextPath: string | null = withPerPage(path, 100);

  while (nextPath) {
    const { data, headers } = await githubApiWithToken<T[]>(token, nextPath);
    allItems.push(...data);
    nextPath = nextPathFromLinkHeader(headers.get('link'));
  }

  return allItems;
}

export function parsePullRequestRef(input: {
  url?: string;
  id?: string;
  repository?: string;
}): GitHubPullRequestRef {
  if (input.url) {
    const match = input.url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!match) {
      throw new Error(`Could not parse GitHub PR from URL: ${input.url}`);
    }
    return {
      owner: match[1],
      repo: match[2],
      number: Number.parseInt(match[3], 10),
    };
  }

  if (input.repository && input.id) {
    const [owner, repo] = input.repository.split('/');
    const number = Number.parseInt(input.id, 10);
    if (owner && repo && Number.isFinite(number)) {
      return { owner, repo, number };
    }
  }

  throw new Error('GitHub PR reference requires either a PR URL or repository + numeric id');
}

function summarizeCiCheckRuns(
  runs: NonNullable<GitHubCheckRunApiResponse['check_runs']>,
): GitHubCiCheckRunsState {
  const checkRuns = runs.filter((run) => !isAdvisoryCheckName(run.name)).map((run) => ({
      id: run.id,
      name: run.name || 'GitHub check run',
      status: run.status || 'unknown',
      conclusion: run.conclusion ?? null,
      htmlUrl: run.html_url,
    }));

  const pendingRuns = checkRuns.filter((run) => run.status !== 'completed');
  const successfulRuns = checkRuns.filter(
    (run) => run.status === 'completed' && run.conclusion === 'success',
  );
  const failedRuns = checkRuns.filter((run) => {
    if (run.status !== 'completed') return false;
    return !['success', 'neutral', 'skipped'].includes(run.conclusion || '');
  });

  const pending = pendingRuns.length > 0 || successfulRuns.length === 0;
  const failed = failedRuns.length > 0;
  const green = checkRuns.length > 0 && successfulRuns.length > 0 && !pending && !failed;
  const verdict: GitHubCiCheckRunsVerdict = failed ? 'red' : green ? 'green' : 'pending';

  return {
    verdict,
    green,
    pending: verdict === 'pending',
    failed,
    total: checkRuns.length,
    successCount: successfulRuns.length,
    pendingCount: pendingRuns.length,
    failedCount: failedRuns.length,
    checkRuns,
    successfulRuns,
    pendingRuns,
    failedRuns,
  };
}

/**
 * Check-runs-only CI verdict for one commit SHA.
 * Unlike getPullRequestState(), this intentionally ignores commit statuses.
 */
export async function getCiCheckRunsState(
  owner: string,
  repo: string,
  sha: string,
): Promise<GitHubCiCheckRunsState> {
  const checkRuns = await withDefaultGitHubCaller('merge', () => githubApiAllCheckRunPages(
    `/repos/${owner}/${repo}/commits/${sha}/check-runs`
  ));
  return summarizeCiCheckRuns(checkRuns);
}

async function getCommitCheckState(
  owner: string,
  repo: string,
  sha: string,
): Promise<{ pending: boolean; failed: boolean }> {
  const [combinedStatus, checkRuns] = await withDefaultGitHubCaller('merge', () => Promise.all([
    githubApi<{ state?: string; statuses?: Array<{ context?: string; state?: string }> }>(`/repos/${owner}/${repo}/commits/${sha}/status`),
    githubApi<GitHubCheckRunApiResponse>(
      `/repos/${owner}/${repo}/commits/${sha}/check-runs`
    ),
  ]));

  // Aggregate state includes advisory contexts, so derive merge-gating status per context.
  const statuses = (combinedStatus.statuses ?? []).filter((status) => !isAdvisoryCheckName(status.context));
  const pendingStatus = statuses.some((status) => status.state === 'pending');
  const failedStatus = statuses.some((status) => status.state === 'failure' || status.state === 'error');
  const ciState = summarizeCiCheckRuns(checkRuns.check_runs || []);

  return {
    pending: pendingStatus || ciState.pendingRuns.length > 0,
    failed: failedStatus || ciState.failed,
  };
}

/** Fetch a pull request's state and aggregate its checks through the GitHub App. */
export async function getPullRequestState(
  owner: string,
  repo: string,
  number: number,
): Promise<GitHubPullRequestState> {
  const pull = await withDefaultGitHubCaller('merge', () => githubApi<{
    html_url?: string;
    state: 'open' | 'closed';
    merged?: boolean;
    merged_at?: string | null;
    mergeable?: boolean | null;
    mergeable_state?: string | null;
    draft?: boolean;
    head?: { sha?: string; ref?: string };
    base?: { ref?: string };
  }>(`/repos/${owner}/${repo}/pulls/${number}`));
  const headSha = pull.head?.sha || '';
  const checkState = headSha
    ? await getCommitCheckState(owner, repo, headSha)
    : { pending: false, failed: false };
  return {
    owner,
    repo,
    number,
    url: pull.html_url,
    state: pull.state === 'open' ? 'OPEN' : 'CLOSED',
    merged: pull.merged === true,
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? null,
    draft: pull.draft === true,
    headSha,
    headRef: pull.head?.ref || '',
    baseBranch: pull.base?.ref || 'main',
    checksPending: checkState.pending,
    checksFailed: checkState.failed,
    ...(pull.merged_at ? { mergedAt: pull.merged_at } : {}),
  };
}

/** List pull requests for a head branch through the GitHub App REST API (no GraphQL). */
export async function listPullRequestsForHead(
  owner: string,
  repo: string,
  branch: string,
  state: 'open' | 'closed' | 'all',
): Promise<GitHubPullRequestForHead[]> {
  const params = new URLSearchParams({
    head: `${owner}:${branch}`,
    state,
  });
  const pulls = await withDefaultGitHubCaller('pr-facts', () => githubApi<Array<{
    number: number;
    html_url?: string;
    state: 'open' | 'closed';
    merged?: boolean;
    merged_at?: string | null;
    merge_commit_sha?: string | null;
    updated_at?: string | null;
    head?: { sha?: string; repo?: RepositoryRef | null };
    base?: { repo?: RepositoryRef | null };
  }>>(`/repos/${owner}/${repo}/pulls?${params.toString()}`));

  // PAN-6285: `head=owner:branch` also matches a fork under the same owner.
  return pulls.filter((pull) => isOwnRepository(pull.head?.repo, pull.base?.repo)).map((pull) => ({
    number: pull.number,
    state: pull.state,
    merged: pull.merged === true || pull.merged_at != null,
    mergedAt: pull.merged_at ?? null,
    mergeCommit: pull.merge_commit_sha ?? null,
    updatedAt: pull.updated_at ?? null,
    url: pull.html_url,
    headSha: pull.head?.sha ?? null,
  }));
}

/** Look up an issue's state through the GitHub App REST API (no GraphQL). */
export async function getIssueState(
  owner: string,
  repo: string,
  number: number,
): Promise<GitHubIssueState> {
  const issue = await withDefaultGitHubCaller('lifecycle', () => githubApi<{ state: 'open' | 'closed' }>(`/repos/${owner}/${repo}/issues/${number}`));
  return { state: issue.state };
}

/** List open issues with their labels through the GitHub App REST API (paginated). */
export async function listOpenIssuesWithLabels(
  owner: string,
  repo: string,
): Promise<GitHubOpenIssueLabels[]> {
  const issues = await withDefaultGitHubCaller('pipeline-membership', () => githubApiAllPages<{
    number: number;
    pull_request?: unknown;
    labels?: Array<string | { name?: string | null }>;
  }>(`/repos/${owner}/${repo}/issues?state=open`));

  return issues
    .filter((issue) => issue.pull_request == null)
    .map((issue) => ({
      number: issue.number,
      labels: (issue.labels ?? [])
        .map((label) => typeof label === 'string' ? label : label.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0),
    }));
}

/** PAN-7251: issues of any state changed at or after `since`, one page. `complete` is false when there are more. */
export async function listIssuesChangedSince(
  owner: string,
  repo: string,
  since: string,
): Promise<{ issues: GitHubIssueLabels[]; complete: boolean }> {
  const rows = await withDefaultGitHubCaller('pipeline-membership', () => githubApi<Array<{
    number: number;
    state: 'open' | 'closed';
    pull_request?: unknown;
    labels?: Array<string | { name?: string | null }>;
  }>>(withPerPage(`/repos/${owner}/${repo}/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(since)}`, 100)));
  return {
    complete: rows.length < 100,
    issues: rows.filter((issue) => issue.pull_request == null).map((issue) => ({
      number: issue.number,
      state: issue.state,
      labels: (issue.labels ?? [])
        .map((label) => typeof label === 'string' ? label : label.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0),
    })),
  };
}

export async function listIssuesWithAnyLabel(
  owner: string,
  repo: string,
  labels: readonly string[],
): Promise<GitHubIssueLabels[]> {
  const byNumber = new Map<number, GitHubIssueLabels>();
  const issueGroups = await withDefaultGitHubCaller('pipeline-membership', () => withConcurrencyLimit(labels.map((label) => async () =>
    githubApiAllPages<{
      number: number;
      state: 'open' | 'closed';
      pull_request?: unknown;
      labels?: Array<string | { name?: string | null }>;
    }>(`/repos/${owner}/${repo}/issues?state=all&labels=${encodeURIComponent(label)}`)
  ), 3));
  for (const issues of issueGroups) {
    for (const issue of issues) {
      if (issue.pull_request != null) continue;
      byNumber.set(issue.number, {
        number: issue.number,
        state: issue.state,
        labels: (issue.labels ?? [])
          .map((value) => typeof value === 'string' ? value : value.name)
          .filter((name): name is string => typeof name === 'string' && name.length > 0),
      });
    }
  }
  return [...byNumber.values()];
}

/** PAN-5218: open an issue as the App's bot. Needs the installation's Issues: write permission. */
export async function createIssueWithApp(
  owner: string,
  repo: string,
  input: { title: string; body: string; assignees?: readonly string[] },
): Promise<{ number: number; url: string }> {
  const issue = await withGitHubCaller('review', () => githubApi<{ number: number; html_url: string }>(`/repos/${owner}/${repo}/issues`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      ...(input.assignees && input.assignees.length > 0 ? { assignees: [...input.assignees] } : {}),
    }),
  }));
  return { number: issue.number, url: issue.html_url };
}

/** Merge a pull request through the GitHub App. */
export async function mergePullRequestWithApp(
  owner: string,
  repo: string,
  number: number,
  method: 'merge' | 'squash' | 'rebase' = 'squash',
  sha?: string,
): Promise<{ merged: boolean; message?: string }> {
  const token = await forWrite(() => installationTokenForApiPath(`/repos/${owner}/${repo}/pulls`));
  const path = `/repos/${owner}/${repo}/pulls/${number}/merge`;
  return withGitHubTimeout(`PUT ${path}`, async (signal) => {
    const response = await withGitHubCaller('merge', () => appRestFetch(
      path,
      {
        method: 'PUT',
        headers: {
          'Authorization': `token ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'overdeck',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          merge_method: method,
          ...(sha ? { sha } : {}),
        }),
        signal,
      }
    ));

    if (response.ok) {
      const data = await response.json() as { merged?: boolean; message?: string };
      return {
        merged: data.merged === true,
        message: data.message,
      };
    }

    const text = await response.text();
    throw new Error(`GitHub merge failed: ${response.status} ${text}`);
  });
}

/** An App slug as GitHub issues it: lower-case letters, digits and dashes. */
function parseAppSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const slug = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : null;
}

/** The slug `pan github connect` writes beside the App's credentials. */
function readAppSlugFile(): string | null {
  try {
    return parseAppSlug(readFileSync(join(APP_DIR, 'app-slug'), 'utf-8'));
  } catch {
    return null;
  }
}

/** The slug of the App the on-disk key belongs to, from `GET /app` under its JWT. */
async function fetchAppSlug(config: GitHubAppConfig): Promise<string> {
  const jwt = generateAppJwt(config.appId, config.privateKey);
  const data = await withGitHubTimeout('GET /app', async (signal) => {
    const response = await appAuthFetch('/app', {
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'overdeck',
      },
      signal,
    });
    if (!response.ok) throw new Error(`GET /app failed: ${response.status} ${await response.text()}`);
    return await response.json() as { slug?: unknown };
  });
  const slug = parseAppSlug(data.slug);
  if (!slug) throw new Error('GET /app returned no slug');
  return slug;
}

let appSlugPromise: Promise<string> | null = null;
let resolvedAppSlug: string | null = null;

/**
 * #4066 review (R3-2): the configured App's bot login, `<slug>[bot]`, which
 * is who the review agent's verdicts are authored by. The slug comes from the
 * App itself: the `app-slug` file its setup writes, else `GET /app` under the
 * App's JWT. Resolved once per process.
 *
 * `null` means no App is configured. With an App configured and its slug
 * unreadable it throws, so a caller deciding who approved trusts no bot rather
 * than a guessed one; a failed resolution is not cached.
 */
export async function resolveAppBotLogin(): Promise<string | null> {
  if (!isGitHubAppConfigured()) return null;
  appSlugPromise ??= (async () => {
    const fromFile = readAppSlugFile();
    if (fromFile) return fromFile;
    const config = loadGitHubAppConfig();
    if (!config) throw new Error('GitHub App credentials are unreadable');
    return fetchAppSlug(config);
  })();
  try {
    resolvedAppSlug = await appSlugPromise;
    return `${resolvedAppSlug}[bot]`;
  } catch (error) {
    appSlugPromise = null;
    throw error;
  }
}

/** Forget the resolved App slug: a new App was set up, or a test starts over. */
export function resetAppBotLoginCache(): void {
  appSlugPromise = null;
  resolvedAppSlug = null;
}

/**
 * The bot identity for git config: the App's slug from `app-slug` (or one
 * {@link resolveAppBotLogin} already resolved). This only names commits. Who
 * approved a merge is decided by {@link resolveAppBotLogin}, which never
 * guesses; the default slug stands in here only when the slug is unknown.
 */
export function getBotIdentity(appConfig?: GitHubAppConfig): { name: string; email: string } {
  const config = appConfig || loadGitHubAppConfig();
  const appId = config?.appId || '0';
  const slug = readAppSlugFile() ?? resolvedAppSlug ?? 'overdeck-agent';
  return {
    name: `${slug}[bot]`,
    email: `${appId}+${slug}[bot]@users.noreply.github.com`,
  };
}

/**
 * Configure a workspace to push as the bot identity.
 * Sets git remote to HTTPS with token auth and configures bot user.
 *
 * @param workspacePath - Path to the git workspace
 * @param owner - GitHub repo owner
 * @param repo - GitHub repo name
 * @param token - Installation access token
 */
export async function configureWorkspaceForBot(
  workspacePath: string,
  owner: string,
  repo: string,
  token: string,
): Promise<void> {
  const { writeFileSync } = await import('fs');
  const { editGitConfig } = await import('./git/config-in-place.js');
  const { name, email } = getBotIdentity();

  // One credential file per repo, outside the git dir — see botCredentialFile.
  // Token is refreshed at workspace creation (~1hr TTL). For long sessions,
  // call refreshWorkspaceToken() to get a fresh one.
  const credFile = ensureBotCredentialFile(owner, repo);
  writeFileSync(credFile, `https://x-access-token:${token}@github.com\n`, { mode: 0o600 });

  // Bot identity, HTTPS remote and credential store, in one in-place write of the shared
  // config (PAN-6734: a `git config`/`git remote set-url` rename would detach a running agent
  // sandbox's read-only mount of it). Nothing is written when every value is already set.
  await editGitConfig(workspacePath, [
    { op: 'set', key: 'user.name', value: name },
    { op: 'set', key: 'user.email', value: email },
    { op: 'set', key: 'remote.origin.url', value: `https://github.com/${owner}/${repo}.git` },
    { op: 'set', key: 'credential.helper', value: `store --file=${credFile}` },
  ]);
}

/**
 * Report a check status on a commit (replaces the need for CI)
 *
 * @param owner - Repo owner
 * @param repo - Repo name
 * @param sha - Commit SHA
 * @param status - Check status
 * @param context - Check name (e.g. "overdeck/review", "overdeck/test")
 * @param description - Short description
 */
export async function reportCommitStatus(
  owner: string,
  repo: string,
  sha: string,
  status: 'pending' | 'success' | 'failure' | 'error',
  context: string,
  description: string,
): Promise<void> {
  const token = await forWrite(() => getRepoInstallationToken(owner, repo));
  if (!token) return; // No App, or the App is not installed on this repository

  const path = `/repos/${owner}/${repo}/statuses/${sha}`;
  await withGitHubTimeout(`POST ${path}`, async (signal) => {
    const response = await withGitHubCaller('review', () => appRestFetch(
      path,
      {
        method: 'POST',
        headers: {
          'Authorization': `token ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'overdeck',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ state: status, context, description }),
        signal,
      }
    ));

    if (!response.ok) {
      const text = await response.text();
      console.warn(`[github-app] Failed to report status: ${response.status} ${text}`);
    }
  });
}

/**
 * Post the `overdeck/tests` commit status for the HEAD of a workspace.
 *
 * Used by verification-runner (pre-review gate) and the test specialist
 * (post-review gate) to record that Overdeck's changed-file-scoped
 * verification gate passed against this exact commit. PAN-3847 (FR-13): CI
 * no longer reads this status — the `test` job in .github/workflows/ci.yml
 * runs vitest on every push. The context keeps its name because branch
 * protection requires it (Decision 7).
 *
 * Non-pipeline pushes (no workspace, no `overdeck/tests` status) cause
 * CI to fall through and run vitest as normal — defense in depth.
 *
 * Failures are non-fatal: status posting is informational and must never
 * block the verification or test specialist's primary outcome.
 */
export async function postOverdeckTestsStatus(
  workspacePath: string,
  owner: string,
  repo: string,
  status: 'success' | 'failure',
  description: string,
  /** PAN-3847 (FR-13): the stamp binds to the tested sha when the caller provides it. */
  sha?: string,
): Promise<void> {
  if (!(await appCoversRepo(owner, repo))) return;
  try {
    const resolvedSha = sha ?? await (async () => {
      const { stdout } = await execAsync('git rev-parse HEAD', {
        cwd: workspacePath,
        env: await hostGitEnv(workspacePath),
        encoding: 'utf-8',
        timeout: 5000,
      });
      return stdout.trim();
    })();
    if (!resolvedSha) return;
    // Context name MUST match branch protection's required_status_checks.contexts
    // for main, which is the singular "overdeck/test". Don't change to plural
    // without coordinating the branch protection rule update.
    await reportCommitStatus(owner, repo, resolvedSha, status, 'overdeck/test', description);
    console.log(
      `[github-app] Posted overdeck/test=${status} for ${resolvedSha.slice(0, 8)} in ${owner}/${repo}`,
    );
  } catch (err: any) {
    console.warn(`[github-app] Failed to post overdeck/test status: ${err.message}`);
  }
}

async function refreshWorkspaceTokenBody(
  workspacePath: string,
): Promise<void> {
  // Must resolve the SAME file configureWorkspaceForBot wrote (see
  // github-credentials.ts) — the old path threw ENOTDIR inside a worktree.
  const { owner, repo } = await resolveWorkspaceRemote(workspacePath);
  const token = await getRepoInstallationToken(owner, repo);
  if (!token) throw new Error(`GitHub App is not installed on ${owner}/${repo}`);
  const { writeFileSync } = await import('fs');
  const credFile = ensureBotCredentialFile(owner, repo);
  writeFileSync(credFile, `https://x-access-token:${token}@github.com\n`, { mode: 0o600 });
}

/**
 * Get GitHub App status for `pan status` display
 */
export function getAppStatus(): {
  configured: boolean;
  appId?: string;
  installationId?: string;
  mode: 'app' | 'fallback';
} {
  const config = loadGitHubAppConfig();
  if (config) {
    return {
      configured: true,
      appId: config.appId,
      installationId: config.installationId,
      mode: 'app',
    };
  }
  return { configured: false, mode: 'fallback' };
}

// ─── Effect API ───────────────────────────────────────────────────────────────

const apiCatch = (operation: string) => (cause: unknown) =>
  new GitHubApiError({
    operation,
    status: 0,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/**
 * Effect-native generateInstallationToken. Fails with ConfigError if the
 * GitHub App is not configured locally; GitHubApiError on transport / 4xx.
 */
export const generateInstallationToken = (
  config?: GitHubAppConfig,
): Effect.Effect<InstallationToken, GitHubApiError | ConfigError> =>
  Effect.gen(function* () {
    const cfg = config ?? loadGitHubAppConfig();
    if (!cfg) {
      return yield* Effect.fail(
        new ConfigError({ message: 'GitHub App not configured' }),
      );
    }
    return yield* Effect.tryPromise({
      try: () => generateInstallationTokenBody(cfg),
      catch: apiCatch('generateInstallationToken'),
    });
  });

/** Effect-native refreshWorkspaceToken — fails with FsError or GitHubApiError. */
export const refreshWorkspaceToken = (
  workspacePath: string,
): Effect.Effect<void, GitHubApiError | ConfigError | FsError> =>
  Effect.gen(function* () {
    const cfg = loadGitHubAppConfig();
    if (!cfg) {
      return yield* Effect.fail(
        new ConfigError({ message: 'GitHub App not configured' }),
      );
    }
    return yield* Effect.tryPromise({
      try: () => refreshWorkspaceTokenBody(workspacePath),
      catch: (cause) =>
        new FsError({
          path: workspacePath,
          operation: 'refreshWorkspaceToken',
          cause,
        }),
    });
  });
