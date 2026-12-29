/**
 * GitHub issue comments and repository access, as the Overdeck App (PAN-6507 D-3).
 *
 * GitHub delegation writes its comments through the App's metered REST door (`githubApi`), so they
 * are authored by `<app-slug>[bot]`, which tells them from the operator's own, and they respect the
 * quota pause. `GitHubTracker` does neither.
 *
 * Every failure is a `GitHubIssueApiError` whose message names the operation and the HTTP status
 * only: GitHub's answer can repeat what was sent, so its text never leaves this module.
 */
import { generateAppJwt, loadGitHubAppConfig, withGitHubTimeout } from './github-app-auth.js';
import type { GitHubQuotaCaller } from '@overdeck/contracts';
import { githubApi, githubApiAllPages } from './github-app.js';
import { withGitHubCaller } from './github-quota/caller-context.js';
import { appAuthFetch } from './github-quota/rest-meter.js';

/** `transient`: try again later. `not_found`: the object is gone or hidden. `refused`: trying again does not help. */
export type GitHubIssueApiErrorKind = 'transient' | 'not_found' | 'refused';

export class GitHubIssueApiError extends Error {
  constructor(
    operation: string,
    readonly kind: GitHubIssueApiErrorKind,
    readonly status: number | null,
    options?: ErrorOptions,
  ) {
    super(`GitHub ${operation} failed: ${status ?? 'no answer'}`, options);
    this.name = 'GitHubIssueApiError';
  }
}

function errorFor(operation: string, status: number | null, cause?: unknown): GitHubIssueApiError {
  const kind = status === null || status === 429 || status >= 500 ? 'transient' : status === 404 ? 'not_found' : 'refused';
  return new GitHubIssueApiError(operation, kind, status, { cause });
}

/**
 * Runs one App REST call. `githubApi` throws `GitHub API <method> <path> failed: <status> <text>`;
 * a network error, a timeout, a rate limit and a quota pause carry no status, so they are transient.
 * The call is recorded as `caller` (PAN-6698). These callers are essential, so a comment write
 * is never skipped during a quota pause, whatever context it runs in.
 */
async function call<T>(operation: string, caller: GitHubQuotaCaller, run: () => Promise<T>): Promise<T> {
  try {
    return await withGitHubCaller(caller, run);
  } catch (error) {
    const match = / failed: (\d{3}) /.exec(error instanceof Error ? error.message : '');
    throw errorFor(operation, match ? Number(match[1]) : null, error);
  }
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function withBody(method: 'POST' | 'PATCH', body: string): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) };
}

/** Posts a comment on an issue and returns its id. */
export async function createIssueComment(owner: string, repo: string, number: number, body: string): Promise<number> {
  const created = await call('comment create', 'mirror', () =>
    githubApi<{ id: number }>(`${repoPath(owner, repo)}/issues/${number}/comments`, withBody('POST', body)),
  );
  return created.id;
}

export async function updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<void> {
  await call('comment edit', 'mirror', () =>
    githubApi(`${repoPath(owner, repo)}/issues/comments/${commentId}`, withBody('PATCH', body)),
  );
}

/** What a request says now; null when GitHub has it no more (404, or 410 for a deleted issue). */
async function readNow<T>(operation: string, path: string): Promise<T | null> {
  try {
    return await call(operation, 'review', () => githubApi<T>(path));
  } catch (error) {
    if (error instanceof GitHubIssueApiError && (error.kind === 'not_found' || error.status === 410)) return null;
    throw error;
  }
}

/** A comment as it is now, or null when it was deleted. */
export async function readIssueComment(owner: string, repo: string, commentId: number): Promise<{ readonly body: string } | null> {
  const comment = await readNow<{ body?: string | null }>('comment read', `${repoPath(owner, repo)}/issues/comments/${commentId}`);
  return comment && { body: comment.body ?? '' };
}

export interface GitHubIssueRequest {
  readonly body: string;
  readonly state: string;
  /** Logins. */
  readonly assignees: readonly string[];
}

/** An issue as it is now, or null when it was deleted. */
export async function readIssueRequest(owner: string, repo: string, number: number): Promise<GitHubIssueRequest | null> {
  const issue = await readNow<{ body?: string | null; state?: string; assignees?: readonly { login?: string }[] | null }>(
    'issue read', `${repoPath(owner, repo)}/issues/${number}`,
  );
  return issue && {
    body: issue.body ?? '',
    state: issue.state ?? '',
    assignees: (issue.assignees ?? []).flatMap(({ login }) => (login === undefined ? [] : [login])),
  };
}

/** The id of the issue's first comment that starts with `marker` and was written by `botLogin`, or null. */
export async function findAppIssueComment(
  owner: string,
  repo: string,
  number: number,
  marker: string,
  botLogin: string,
): Promise<number | null> {
  const comments = await call('comment search', 'mirror', () =>
    githubApiAllPages<{ id: number; body?: string | null; user?: { login?: string } | null }>(
      `${repoPath(owner, repo)}/issues/${number}/comments`,
    ),
  );
  const login = botLogin.toLowerCase();
  return comments.find((comment) => comment.body?.startsWith(marker) && comment.user?.login?.toLowerCase() === login)?.id ?? null;
}

export type GitHubRepoPermission = 'admin' | 'write' | 'read' | 'none';

/**
 * What `login` may do in the repository now. GitHub reports maintain as `write` and triage as
 * `read`; a 404 and any value this does not know are `none`.
 */
export async function repoPermission(owner: string, repo: string, login: string): Promise<GitHubRepoPermission> {
  try {
    const { permission } = await call('access lookup', 'review', () =>
      githubApi<{ permission?: unknown }>(`${repoPath(owner, repo)}/collaborators/${encodeURIComponent(login)}/permission`),
    );
    return permission === 'admin' || permission === 'write' || permission === 'read' ? permission : 'none';
  } catch (error) {
    if (error instanceof GitHubIssueApiError && error.kind === 'not_found') return 'none';
    throw error;
  }
}

export interface GitHubInstallationAccess {
  readonly permissions: Record<string, string>;
  readonly events: string[];
}

/**
 * The permissions and webhook events the repository's installation granted the App, read with the
 * App's own JWT; null when no App is configured or it is not installed on the repository.
 */
export async function repoInstallationAccess(owner: string, repo: string): Promise<GitHubInstallationAccess | null> {
  const config = loadGitHubAppConfig();
  if (!config) return null;
  const operation = 'installation lookup';
  const jwt = generateAppJwt(config.appId, config.privateKey);
  let status: number;
  let body: { permissions?: Record<string, string>; events?: string[] } | null;
  try {
    ({ status, body } = await withGitHubTimeout(`GET ${operation}`, async (signal) => {
      const response = await appAuthFetch(`${repoPath(owner, repo)}/installation`, {
        headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'overdeck' },
        signal,
      });
      return { status: response.status, body: response.status === 200 ? await response.json() : null };
    }));
  } catch (error) {
    throw errorFor(operation, null, error);
  }
  if (status === 404) return null;
  if (body === null) throw errorFor(operation, status);
  return { permissions: body.permissions ?? {}, events: body.events ?? [] };
}
