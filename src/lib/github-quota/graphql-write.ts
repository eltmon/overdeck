/**
 * PAN-7465: one GraphQL mutation. `graphql-partial.ts` only reads.
 *
 * It is a write: neither the hourly limit nor the budget refuses it. In a burst
 * pause it waits, and one that GitHub refused for a burst is sent once more: it
 * changed nothing (PAN-7625). Otherwise it is sent once. When the connection is
 * lost, nobody knows whether the write arrived, so the caller reads before it
 * writes again.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { withRequestLimit } from '../time-limit.js';
import { classifyGitHubRefusal } from './classify.js';
import type { Patience } from './burst-pause.js';
import { gitHubFetch, gitHubNetworkCall, withOnceMore } from './github-door.js';
import type { GitHubGraphqlDeps, GitHubGraphqlError, GitHubGraphqlPartial } from './graphql-partial.js';
import { queueLedgerEntry, type LedgerEntryInput } from './ledger.js';
import { GitHubRateLimitedError, recordGitHubRefusal } from './pause-gate.js';
import { rateLimitHeaderFields } from './rest-meter.js';
import { noteGhTokenRefused, getGhUserToken } from './user-token.js';

const GRAPHQL_URL = 'https://api.github.com/graphql';
const WRITE_TIMEOUT_MS = 30_000;
const LINE = { pool: 'user', bucket: 'graphql', family: 'graphql', op: 'POST graphql' } as const;

interface Body<T> { data?: T | null; errors?: GitHubGraphqlError[]; message?: string }

function parseBody<T>(text: string): Body<T> | null {
  try {
    return JSON.parse(text) as Body<T> | null;
  } catch {
    return null; // a gateway's error page
  }
}

/**
 * `data` holds what GitHub did, field by field. A field it refused is null and named in `errors`; GitHub runs the
 * fields one after the other and does not stop at a refused one. Throws when there is no `data` at all.
 */
export async function githubGraphqlWrite<T>(
  mutation: string,
  variables: Record<string, unknown>,
  options: { caller: GitHubQuotaCaller; signal?: AbortSignal },
  deps: GitHubGraphqlDeps = {},
): Promise<GitHubGraphqlPartial<T>> {
  if (!/^\s*mutation\b/.test(mutation)) throw new Error('githubGraphqlWrite only writes');
  const { caller, signal } = options;
  const token = await (deps.userToken ?? getGhUserToken)();
  if (token === null) throw new Error('GitHub GraphQL: no gh login');
  return withOnceMore({ caller, write: true }, (patience) => sendGraphqlWrite<T>({ mutation, variables, token, caller, signal, patience }, deps));
}

async function sendGraphqlWrite<T>(
  { mutation, variables, token, caller, signal, patience }: {
    mutation: string; variables: Record<string, unknown>; token: string; caller: GitHubQuotaCaller; signal: AbortSignal | undefined; patience: Patience;
  },
  deps: GitHubGraphqlDeps,
): Promise<GitHubGraphqlPartial<T>> {

  const line: LedgerEntryInput = { ...LINE, kind: 'call', caller, cost: 1, estimated: true, outcome: 'ok' };
  const { response, text } = await gitHubNetworkCall(
    { caller, write: true, signal, ledger: line, limit: LINE, patience },
    () => withRequestLimit('GitHub GraphQL', WRITE_TIMEOUT_MS, async (limit) => {
      const answer = await gitHubFetch(deps.fetchImpl ?? fetch, GRAPHQL_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'overdeck' },
        body: JSON.stringify({ query: mutation, variables }),
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
      });
      return { response: answer, text: await answer.text() };
    }),
  );

  const { status, headers } = response;
  const seen = { ...line, ...rateLimitHeaderFields(headers), status };
  const body = parseBody<T>(text);
  const errors = body?.errors ?? [];
  if (response.ok && body?.data) {
    queueLedgerEntry(seen);
    return { data: body.data, errors };
  }
  const message = errors.map((error) => error.message).join('; ') || (body?.message ?? '');
  const limited = errors.some((error) => error.type === 'RATE_LIMITED');
  const refusal = classifyGitHubRefusal({ status: limited ? 403 : status, headers, family: LINE.family, message: limited ? `API rate limit exceeded: ${message}` : message });
  if (refusal) throw new GitHubRateLimitedError(await recordGitHubRefusal({ pool: LINE.pool, bucket: LINE.bucket, caller, refusal, ledger: { op: LINE.op, ...rateLimitHeaderFields(headers), family: LINE.family, status } }));
  queueLedgerEntry({ ...seen, outcome: 'error' });
  if (status === 401) noteGhTokenRefused(token);
  throw new Error(`GitHub GraphQL: HTTP ${status}${message ? `: ${message}` : ''}`);
}
