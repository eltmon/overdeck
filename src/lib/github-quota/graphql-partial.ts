/**
 * PAN-7396: a GraphQL read that keeps what GitHub did answer.
 *
 * A query over many repositories gets `data` and `errors` together when one of
 * them cannot be read. The other GraphQL doors throw on any error; this one
 * returns both. It spends the `gh` user's GraphQL limit, through the same
 * pause gate, network door and ledger as every other call. Ask for
 * `rateLimit { cost }` in the query to have its real cost recorded.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { withRequestLimit } from '../time-limit.js';
import { classifyGitHubRefusal } from './classify.js';
import type { Patience } from './burst-pause.js';
import { gitHubFetch, gitHubNetworkCall, withOnceMore } from './github-door.js';
import { queueLedgerEntry, type LedgerEntryInput } from './ledger.js';
import { assertGitHubCallAllowed, GitHubRateLimitedError, recordGitHubRefusal } from './pause-gate.js';
import { rateLimitHeaderFields } from './rest-meter.js';
import { noteGhTokenRefused, getGhUserToken } from './user-token.js';

const GRAPHQL_URL = 'https://api.github.com/graphql';
export const GRAPHQL_TIMEOUT_MS = 30_000;
const LINE = { pool: 'user', bucket: 'graphql', family: 'graphql', op: 'POST graphql' } as const;

export interface GitHubGraphqlError {
  message: string;
  /** GitHub's own name for it, such as `NOT_FOUND` or `FORBIDDEN`. */
  type?: string;
  /** Where in `data` the null is; its first element is the alias. */
  path?: Array<string | number>;
}

export interface GitHubGraphqlPartial<T> {
  /** A field GitHub could not answer is null, and `errors` says why. */
  data: T;
  /** Empty when everything was answered. */
  errors: GitHubGraphqlError[];
}

export interface GitHubGraphqlDeps {
  fetchImpl?: typeof fetch;
  userToken?: () => Promise<string | null>;
}

/** A sent operation that changes something, outside of comments. */
const CHANGES_SOMETHING = /(?:^|\})\s*(?:mutation|subscription)\b/;

interface GraphqlBody<T> { data?: T | null; errors?: GitHubGraphqlError[]; message?: string }

function parseBody<T>(text: string): GraphqlBody<T> | null {
  try {
    return JSON.parse(text) as GraphqlBody<T> | null;
  } catch {
    return null; // a gateway's error page
  }
}

/**
 * Throws when GitHub gave no `data` at all: `GitHubQuotaPausedError` and
 * `NetworkPausedError` (not sent), `GitHubRateLimitedError`, the connection's
 * own error, or an `Error` with the status or GitHub's messages.
 */
export async function githubGraphqlPartial<T>(
  query: string,
  variables: Record<string, unknown>,
  options: { caller: GitHubQuotaCaller; signal?: AbortSignal },
  deps: GitHubGraphqlDeps = {},
): Promise<GitHubGraphqlPartial<T>> {
  const { caller, signal } = options;
  if (CHANGES_SOMETHING.test(query.replace(/#.*$/gm, ''))) throw new Error('githubGraphqlPartial only reads');
  assertGitHubCallAllowed(caller, LINE.pool, LINE.bucket);
  const token = await (deps.userToken ?? getGhUserToken)();
  if (token === null) throw new Error('GitHub GraphQL: no gh login');
  return withOnceMore({ caller, write: false }, (patience) => sendGraphqlRead<T>({ query, variables, token, caller, signal, patience }, deps));
}

async function sendGraphqlRead<T>(
  { query, variables, token, caller, signal, patience }: {
    query: string; variables: Record<string, unknown>; token: string; caller: GitHubQuotaCaller; signal: AbortSignal | undefined; patience: Patience;
  },
  deps: GitHubGraphqlDeps,
): Promise<GitHubGraphqlPartial<T>> {

  const line: LedgerEntryInput = { ...LINE, kind: 'call', caller, cost: 1, estimated: true, outcome: 'ok' };
  const { response, text } = await gitHubNetworkCall(
    { caller, write: false, waitLimitMs: GRAPHQL_TIMEOUT_MS, signal, ledger: line, limit: LINE, patience },
    () => withRequestLimit('GitHub GraphQL', GRAPHQL_TIMEOUT_MS, async (limit) => {
      const answer = await gitHubFetch(deps.fetchImpl ?? fetch, GRAPHQL_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'overdeck',
        },
        body: JSON.stringify({ query, variables }),
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
      });
      return { response: answer, text: await answer.text() };
    }),
  );

  const { status, headers } = response;
  const seen = { ...line, ...rateLimitHeaderFields(headers), status };
  const body = parseBody<T>(text);
  const data = body?.data ?? null;
  const errors = body?.errors ?? [];
  const messages = errors.map((error) => error.message).join('; ') || (body?.message ?? '');

  // GraphQL refuses with a 200 whose error has this type; an unread repository's error must not count as a refusal.
  const limited = errors.some((error) => error.type === 'RATE_LIMITED');
  if (!response.ok || limited || data === null) {
    // GraphQL has a limit per user that these headers do not show, so budget left in them does not make this a burst limit.
    const seenEmpty = !limited || seen.remaining === 0;
    const refusal = classifyGitHubRefusal({
      status: response.ok ? 403 : status, ...(seenEmpty ? { headers } : {}), family: LINE.family,
      message: limited ? `API rate limit exceeded: ${messages}` : messages,
    });
    if (refusal) {
      const { pool, bucket } = LINE;
      throw new GitHubRateLimitedError(await recordGitHubRefusal({
        pool, bucket, caller, refusal, ledger: { op: LINE.op, ...rateLimitHeaderFields(headers), family: LINE.family, status },
      }));
    }
    queueLedgerEntry({ ...seen, outcome: 'error' });
    if (status === 401) noteGhTokenRefused(token);
    throw new Error(`GitHub GraphQL: HTTP ${status}${messages ? `: ${messages}` : ''}`);
  }

  const cost = (data as { rateLimit?: { cost?: unknown } | null }).rateLimit?.cost;
  queueLedgerEntry({ ...seen, ...(typeof cost === 'number' ? { cost, estimated: false } : {}) });
  return { data, errors };
}
