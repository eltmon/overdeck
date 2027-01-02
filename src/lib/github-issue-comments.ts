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

/** Answers in the discussion of a line of a pull request and returns the comment's id. `discussion` is the comment that opened it. */
export async function replyToReviewComment(owner: string, repo: string, number: number, discussion: number, body: string): Promise<number> {
  const created = await call('review reply', 'mirror', () =>
    githubApi<{ id: number }>(`${repoPath(owner, repo)}/pulls/${number}/comments/${discussion}/replies`, withBody('POST', body)),
  );
  return created.id;
}

/** A note on one line of the new side of a change. */
export interface GitHubReviewNote {
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

/** Puts notes on the lines of one commit, all or none. It is a comment: it neither approves nor asks for changes. */
export async function createReviewNotes(owner: string, repo: string, number: number, commit: string, body: string, notes: readonly GitHubReviewNote[]): Promise<void> {
  const review = { commit_id: commit, event: 'COMMENT', body, comments: notes.map((note) => ({ ...note, side: 'RIGHT' })) };
  await call('review notes', 'mirror', () => githubApi(`${repoPath(owner, repo)}/pulls/${number}/reviews`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(review) }));
}

/** Whether a bot wrote something that has `mark` since then, under the issue, in a discussion of a review or as a review. */
export async function hasBotPost(owner: string, repo: string, number: number, where: 'issue' | 'discussion' | 'review', mark: string, sinceMs: number): Promise<boolean> {
  const since = `?since=${encodeURIComponent(new Date(sinceMs).toISOString())}`;
  const path = { issue: `issues/${number}/comments${since}`, discussion: `pulls/${number}/comments${since}`, review: `pulls/${number}/reviews` }[where];
  const posts = await call('post search', 'mirror', () => githubApiAllPages<{ body?: string | null; user?: { type?: string } | null }>(`${repoPath(owner, repo)}/${path}`));
  return posts.some(({ body, user }) => user?.type === 'Bot' && body?.includes(mark) === true);
}

/** What a reaction stands on. `id` is the number of an issue or a pull request, or the id of a comment. */
export interface GitHubReactionPlace {
  readonly kind: 'issue' | 'comment' | 'review-comment';
  readonly id: number;
}

/** Puts a reaction of the App there. GitHub takes one that is there already as a success. */
export async function addReaction(owner: string, repo: string, { kind, id }: GitHubReactionPlace, content: 'eyes' | '+1'): Promise<void> {
  const path = { issue: `issues/${id}`, comment: `issues/comments/${id}`, 'review-comment': `pulls/comments/${id}` }[kind];
  await call('reaction', 'mirror', () =>
    githubApi(`${repoPath(owner, repo)}/${path}/reactions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) }),
  );
}

export async function updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<void> {
  await call('comment edit', 'mirror', () =>
    githubApi(`${repoPath(owner, repo)}/issues/comments/${commentId}`, withBody('PATCH', body)),
  );
}

/** Deletes a comment under an issue or pull request. */
export async function deleteIssueComment(owner: string, repo: string, commentId: number): Promise<void> {
  await call('comment delete', 'mirror', () => githubApi(`${repoPath(owner, repo)}/issues/comments/${commentId}`, { method: 'DELETE' }));
}

/** Deletes a comment in a discussion of a review. */
export async function deleteReviewComment(owner: string, repo: string, commentId: number): Promise<void> {
  await call('review comment delete', 'mirror', () => githubApi(`${repoPath(owner, repo)}/pulls/comments/${commentId}`, { method: 'DELETE' }));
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

/** Where words on GitHub are: the body of an issue or pull request, or what somebody wrote under one. `number` is that of the issue. */
export interface GitHubTextSource {
  readonly kind: 'body' | 'comment' | 'review' | 'review-comment';
  readonly id: number;
  readonly number: number;
}

/** The words as they are now, or null when they were deleted. */
export async function readGitHubText(owner: string, repo: string, { kind, id, number }: GitHubTextSource): Promise<string | null> {
  const path = { body: `issues/${number}`, comment: `issues/comments/${id}`, review: `pulls/${number}/reviews/${id}`, 'review-comment': `pulls/comments/${id}` }[kind];
  const found = await readNow<{ body?: string | null }>('text read', `${repoPath(owner, repo)}/${path}`);
  return found && (found.body ?? '');
}

/** A pull request with its newest commit as GitHub has it now, or null when there is none. */
export async function readGitHubPullRequest(owner: string, repo: string, number: number): Promise<{ readonly head: string | null; readonly title: string } | null> {
  const found = await readNow<{ title?: string; head?: { sha?: string } }>('pull request read', `${repoPath(owner, repo)}/pulls/${number}`);
  return found && { head: found.head?.sha ?? null, title: found.title ?? '' };
}

/** Who has this login now, or null when nobody has. The id stays with the person, and a login can go to somebody else. */
export async function readGitHubUser(login: string): Promise<{ readonly id: number; readonly login: string } | null> {
  const user = await readNow<{ id: number; login: string; type?: string }>('user read', `/users/${encodeURIComponent(login)}`);
  return user?.type === 'User' ? { id: user.id, login: user.login } : null;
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
