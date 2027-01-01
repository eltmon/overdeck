/**
 * GitHubClient Effect service (PAN-449)
 *
 * Wraps the GitHub REST API in an Effect service with typed errors.
 */

import { Effect, Layer, Context } from 'effect';
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import type { Patience } from '../../../lib/github-quota/burst-pause.js';
import { gitHubFetch, gitHubNetworkCall, isWriteMethod, withOnceMore } from '../../../lib/github-quota/github-door.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from '../../../lib/github-quota/pause-gate.js';
import { familyForRestPath, opForRestPath } from '../../../lib/github-quota/family.js';
import { recordPatResponse } from '../../../lib/github-quota/rest-meter.js';
import { withRequestLimit } from '../../../lib/time-limit.js';
import { getGitHubConfig } from './tracker-config.js';
import type { StateLabel } from '../../../lib/lifecycle/issue-state-write.js';
import {
  IssueNotFound,
  RateLimited,
  TrackerApiError,
  TrackerNotConfigured,
} from './typed-errors.js';

// ─── Domain types ─────────────────────────────────────────────────────────────

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed';
  readonly labels: ReadonlyArray<{ readonly id: number; readonly name: string }>;
  readonly htmlUrl: string;
}

export interface GitHubLabel {
  readonly id: number;
  readonly name: string;
  readonly color: string;
}

export interface GitHubComment {
  readonly id: number;
  readonly body: string;
  readonly user: string;
  /** GitHub's `author_association` (`OWNER`, `MEMBER`, `COLLABORATOR`, `NONE`, ...); PAN-5696. */
  readonly authorAssociation?: string;
  readonly createdAt: string;
}

// ─── Service interface ────────────────────────────────────────────────────────

export type GitHubClientError = TrackerApiError | RateLimited | TrackerNotConfigured;

export interface GitHubClientShape {
  /**
   * Get a GitHub issue by owner/repo/number.
   */
  readonly getIssue: (
    owner: string,
    repo: string,
    number: number,
  ) => Effect.Effect<GitHubIssue, IssueNotFound | GitHubClientError>;

  /**
   * Close a GitHub issue.
   */
  readonly closeIssue: (
    owner: string,
    repo: string,
    number: number,
  ) => Effect.Effect<void, GitHubClientError>;

  /**
   * Reopen a GitHub issue.
   */
  readonly reopenIssue: (
    owner: string,
    repo: string,
    number: number,
  ) => Effect.Effect<void, GitHubClientError>;

  /**
   * Add a label to an issue. Creates the label in the repo if it does not exist.
   */
  readonly addLabel: (
    owner: string,
    repo: string,
    number: number,
    label: string,
  ) => Effect.Effect<void, GitHubClientError>;

  /**
   * Remove a label from an issue. Non-fatal if label is not present.
   */
  readonly removeLabel: (
    owner: string,
    repo: string,
    number: number,
    label: string,
  ) => Effect.Effect<void, GitHubClientError>;

  /**
   * Ensure a label exists in the repo (create if absent).
   */
  readonly ensureLabel: (
    owner: string,
    repo: string,
    name: string,
    color?: string,
    description?: string,
  ) => Effect.Effect<GitHubLabel, GitHubClientError>;

  /**
   * PAN-7541: sets and takes off labels and reopens an issue that a merge closed, in one write. False when GitHub did not say how the
   * issue is now: then nothing was written, and the single calls do it. A client without it always uses those.
   */
  readonly writeState?: (
    owner: string,
    repo: string,
    number: number,
    change: { readonly add: readonly StateLabel[]; readonly remove: readonly string[] },
  ) => Effect.Effect<boolean, GitHubClientError>;

  /**
   * Add a comment to an issue.
   */
  readonly addComment: (
    owner: string,
    repo: string,
    number: number,
    body: string,
  ) => Effect.Effect<void, GitHubClientError>;

  /**
   * Get comments on an issue.
   */
  readonly getComments: (
    owner: string,
    repo: string,
    number: number,
    perPage?: number,
  ) => Effect.Effect<ReadonlyArray<GitHubComment>, GitHubClientError>;
}

// ─── Service tag ──────────────────────────────────────────────────────────────

export class GitHubClient extends Context.Service<GitHubClient, GitHubClientShape>()(
  'overdeck/dashboard/GitHubClient',
) {}

// ─── Live layer ───────────────────────────────────────────────────────────────

const REQUEST_LIMIT_MS = 30_000;

/**
 * PAN-7552: this client reads one ticket or its labels only to change its status or to plan it, never as a look. The
 * steps of a change are Effects, so no event can be around them: each request opens its own, or joins the one that is open.
 */
function inTicketEvent<T>(url: string, send: () => Promise<T>): Promise<T> {
  const [, repository, number] = /\/repos\/([^/]+\/[^/]+)\/(?:issues\/(\d+)|labels)(?:[/?]|$)/.exec(url) ?? [];
  return repository ? withGitHubEvent('issue-write', number ? `${repository}#${number}` : repository, send) : send();
}

function wrapGitHubError(err: unknown): TrackerApiError | RateLimited {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('rate limit') || msg.includes('429')) {
    return new RateLimited({ retryAfter: 60 });
  }
  return new TrackerApiError({ tracker: 'github', message: msg, cause: err });
}

function makeGitHubClientImpl(token: string): GitHubClientShape {
  const headers = {
    Authorization: `token ${token}`,
    Accept: 'application/vnd.github.v3+json',
    'Content-Type': 'application/json',
  };

  // Track rate limit state across requests
  let rateLimitRemaining = 5000;
  let rateLimitResetAt = 0; // Unix timestamp in seconds

  /** PAN-7625: one that GitHub refused for a burst is sent once more after the pause. The event is around both: with it, a read is no look. */
  function ghFetch(url: string, init?: RequestInit): Promise<Response> {
    return inTicketEvent(url, () => withOnceMore({ caller: 'tracker-client', write: isWriteMethod(init?.method) }, (patience) => ghFetchOnce(url, init, patience)))
      .catch((error: unknown) => {
        if (!(error instanceof GitHubRateLimitedError || error instanceof GitHubQuotaPausedError)) throw error;
        throw new RateLimited({ retryAfter: Math.max(1, Math.ceil((Date.parse(error.until) - Date.now()) / 1000)) });
      });
  }

  async function ghFetchOnce(url: string, init: RequestInit | undefined, patience: Patience): Promise<Response> {
    // PAN-6698 FR-5: never hold a caller until the hourly reset; fail fast instead.
    if (rateLimitRemaining < 5 && rateLimitResetAt > 0) {
      const waitSec = rateLimitResetAt - Math.floor(Date.now() / 1000);
      if (waitSec > 0) throw new RateLimited({ retryAfter: waitSec });
    }

    const res = await gitHubNetworkCall({
      caller: 'tracker-client', write: isWriteMethod(init?.method), waitLimitMs: REQUEST_LIMIT_MS,
      limit: { pool: 'pat', bucket: 'rest', family: familyForRestPath(url) }, patience,
      ledger: {
        kind: 'call', caller: 'tracker-client', pool: 'pat', bucket: 'rest', cost: 0, estimated: false, outcome: 'ok',
        family: familyForRestPath(url), op: opForRestPath(init?.method, url),
      },
    }, () => withRequestLimit('GitHub request', REQUEST_LIMIT_MS, (signal) =>
      gitHubFetch(fetch, url, { ...init, headers: { ...headers, ...init?.headers }, signal })));

    // Track rate limit headers from every response (headers may be absent in tests/mocks)
    if (res.headers && typeof res.headers.get === 'function') {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetAt = res.headers.get('x-ratelimit-reset');
      if (remaining !== null) rateLimitRemaining = parseInt(remaining, 10);
      if (resetAt !== null) rateLimitResetAt = parseInt(resetAt, 10);
    }

    // PAN-4264: meter the PAT pool; a 403/429 rate-limit refusal also pauses
    // the PAT REST bucket for non-essential callers.
    const quotaPause = await recordPatResponse(res, url, init?.method);
    if (quotaPause?.kind === 'secondary') throw new GitHubRateLimitedError(quotaPause);

    if (res.status === 404) throw new IssueNotFound({ id: url });
    if (res.status === 429) {
      // Respect Retry-After header if present
      const retryAfter = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('Retry-After')
        : null;
      const retryAfterSec = retryAfter ? parseInt(retryAfter, 10) : 60;
      throw new RateLimited({ retryAfter: retryAfterSec });
    }
    if (quotaPause) {
      const pauseSec = Math.ceil((Date.parse(quotaPause.until) - Date.now()) / 1000);
      throw new RateLimited({ retryAfter: Math.max(1, pauseSec) });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status}: ${body}`);
    }
    return res;
  }

  return {
    getIssue: (owner, repo, number) =>
      Effect.tryPromise({
        try: async () => {
          const res = await ghFetch(
            `https://api.github.com/repos/${owner}/${repo}/issues/${number}`,
          );
          const data = (await res.json()) as any;
          return {
            number: data.number as number,
            title: data.title as string,
            body: (data.body ?? '') as string,
            state: data.state as 'open' | 'closed',
            labels: (data.labels ?? []).map((l: any) => ({ id: l.id, name: l.name })),
            htmlUrl: data.html_url as string,
          } satisfies GitHubIssue;
        },
        catch: (err) => {
          if (err instanceof IssueNotFound || err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    closeIssue: (owner, repo, number) =>
      Effect.tryPromise({
        try: async () => {
          await ghFetch(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
            method: 'PATCH',
            body: JSON.stringify({ state: 'closed' }),
          });
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    reopenIssue: (owner, repo, number) =>
      Effect.tryPromise({
        try: async () => {
          await ghFetch(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
            method: 'PATCH',
            body: JSON.stringify({ state: 'open' }),
          });
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    addLabel: (owner, repo, number, label) =>
      Effect.tryPromise({
        try: async () => {
          await ghFetch(
            `https://api.github.com/repos/${owner}/${repo}/issues/${number}/labels`,
            {
              method: 'POST',
              body: JSON.stringify({ labels: [label] }),
            },
          );
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    removeLabel: (owner, repo, number, label) =>
      Effect.tryPromise({
        try: async () => {
          try {
            await ghFetch(
              `https://api.github.com/repos/${owner}/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`,
              { method: 'DELETE' },
            );
          } catch (err) {
            // 404 means label was not on the issue — non-fatal
            if (err instanceof IssueNotFound) return;
            throw err;
          }
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    ensureLabel: (owner, repo, name, color = '0075ca', description = '') =>
      Effect.tryPromise({
        try: async () => {
          // Try to create; if the label already exists (422), fall back to fetching it.
          let createRes: Response;
          try {
            createRes = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/labels`, {
              method: 'POST',
              body: JSON.stringify({ name, color, description }),
            });
          } catch (err) {
            // ghFetch throws on !res.ok including 422 (label already exists)
            if (err instanceof Error && err.message.startsWith('GitHub API 422')) {
              const getRes = await ghFetch(
                `https://api.github.com/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}`,
              );
              const data = (await getRes.json()) as any;
              return { id: data.id, name: data.name, color: data.color } satisfies GitHubLabel;
            }
            throw err;
          }
          const data = (await createRes.json()) as any;
          return { id: data.id, name: data.name, color: data.color } satisfies GitHubLabel;
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    addComment: (owner, repo, number, body) =>
      Effect.tryPromise({
        try: async () => {
          await ghFetch(
            `https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments`,
            {
              method: 'POST',
              body: JSON.stringify({ body }),
            },
          );
        },
        catch: (err) => {
          if (err instanceof RateLimited) return err;
          return wrapGitHubError(err);
        },
      }),

    getComments: (owner, repo, number, perPage = 50) =>
      Effect.tryPromise({
        try: async () => {
          const res = await ghFetch(
            `https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments?per_page=${perPage}`,
          );
          const data = (await res.json()) as any[];
          return data.map((c) => ({
            id: c.id as number,
            body: c.body as string,
            user: c.user?.login ?? 'unknown',
            authorAssociation: c.author_association as string | undefined,
            createdAt: c.created_at as string,
          })) satisfies GitHubComment[];
        },
        catch: (err): GitHubClientError => {
          if (err instanceof RateLimited) return err;
          if (err instanceof IssueNotFound) {
            return new TrackerApiError({
              tracker: 'github',
              message: `Issue not found: ${err.id}`,
              cause: err,
            });
          }
          return wrapGitHubError(err);
        },
      }),
  };
}

export const GitHubClientLive = Layer.effect(
  GitHubClient,
  Effect.gen(function* () {
    const config = getGitHubConfig();
    if (!config) {
      return yield* Effect.fail(new TrackerNotConfigured({ tracker: 'github' }));
    }
    return makeGitHubClientImpl(config.token);
  }),
);

let _githubClientImpl: GitHubClientShape | null = null;
let _githubClientToken: string | null = null;

function getGitHubClient(): GitHubClientShape {
  const config = getGitHubConfig();
  if (!config) {
    const fail = Effect.fail(new TrackerNotConfigured({ tracker: 'github' }));
    return {
      getIssue: () => fail,
      closeIssue: () => fail,
      reopenIssue: () => fail,
      addLabel: () => fail,
      removeLabel: () => fail,
      ensureLabel: () => fail,
      addComment: () => fail,
      getComments: () => fail,
    };
  }
  if (_githubClientToken !== config.token || !_githubClientImpl) {
    _githubClientToken = config.token;
    _githubClientImpl = makeGitHubClientImpl(config.token);
  }
  return _githubClientImpl;
}

/**
 * Layer that provides a GitHubClient which dynamically checks configuration on each call.
 * This avoids caching a no-op client if the config wasn't ready at layer construction time.
 */
export const GitHubClientOptionalLive = Layer.effect(
  GitHubClient,
  Effect.succeed({
    getIssue: (...args) => getGitHubClient().getIssue(...args),
    closeIssue: (...args) => getGitHubClient().closeIssue(...args),
    reopenIssue: (...args) => getGitHubClient().reopenIssue(...args),
    addLabel: (...args) => getGitHubClient().addLabel(...args),
    removeLabel: (...args) => getGitHubClient().removeLabel(...args),
    ensureLabel: (...args) => getGitHubClient().ensureLabel(...args),
    addComment: (...args) => getGitHubClient().addComment(...args),
    getComments: (...args) => getGitHubClient().getComments(...args),
  } as GitHubClientShape),
);
