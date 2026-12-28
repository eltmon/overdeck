/**
 * PAN-6698 WI-12: the conditional REST door, for reads that repeat.
 *
 * It sends `If-None-Match` with the last ETag of the same `etagKey`. GitHub
 * answers an unchanged resource with 304, which does not count against the
 * hourly budget. It spends the App installation's limit where the App is
 * installed, and the `gh` user's elsewhere, through the same gate and ledger
 * as every other door.
 *
 * ETags are in memory only (D-13): a restart costs one full read per resource.
 */
import type { GitHubQuotaCaller, GitHubQuotaPool } from '@overdeck/contracts';

import { forgetRefusedInstallationToken, withGitHubTimeout } from '../github-app-auth.js';
import { getRepoInstallationToken } from '../github-app-installations.js';
import { familyForRestPath, opForRestPath } from './family.js';
import { gitHubFetch } from './github-door.js';
import { assertGitHubCallAllowed, GitHubRateLimitedError } from './pause-gate.js';
import { recordRestResponse } from './rest-meter.js';
import { noteGhTokenRefused, getGhUserToken } from './user-token.js';

const GITHUB_API_ORIGIN = 'https://api.github.com';

export interface GitHubRestRequest {
  caller: GitHubQuotaCaller;
  /** `owner/repo`: it decides which identity's limit the call spends. */
  repo: string;
  /** Path and query, without a leading slash: `repos/o/r/pulls?state=open`. */
  path: string;
  /** Names the resource whose ETag is kept; without it the read is unconditional. */
  etagKey?: string;
  /** Return the new ETag without storing it: a paged pass commits its ETags only when every page answered. */
  deferEtag?: boolean;
}

export type GitHubRestResult<T> =
  | { status: 200; body: T; etag?: string; nextPath: string | null }
  | { status: 304 }
  | { status: 404 };

export interface GitHubRestDeps {
  fetchImpl?: typeof fetch;
  installationToken?: (owner: string, repo: string) => Promise<string | null>;
  userToken?: () => Promise<string | null>;
}

const etags = new Map<string, string>();

export function commitEtags(entries: ReadonlyArray<{ etagKey: string; etag: string }>): void {
  for (const { etagKey, etag } of entries) etags.set(etagKey, etag);
}

/** Drop ETags whose body the caller no longer holds, so the next read answers in full. */
export function forgetEtags(etagKeys: Iterable<string>): void {
  for (const key of etagKeys) etags.delete(key);
}

/** Tests only. */
export function resetEtagsForTests(): void {
  etags.clear();
}

/** The path and query of the `Link: …; rel="next"` header, or null on the last page. */
function nextPathOf(headers: Headers): string | null {
  const target = /<([^>]+)>\s*;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
  if (!target) return null;
  const url = new URL(target);
  return url.origin === GITHUB_API_ORIGIN ? `${url.pathname}${url.search}`.replace(/^\//, '') : null;
}

/**
 * One GET. Throws `GitHubQuotaPausedError` (a non-essential caller during a
 * pause; nothing is sent), `NetworkPausedError` (not sent either),
 * `GitHubRateLimitedError` (GitHub refused), the connection's own error, or an
 * `Error` naming the status and the operation.
 */
export async function githubRest<T>(request: GitHubRestRequest, deps: GitHubRestDeps = {}): Promise<GitHubRestResult<T>> {
  const { caller, repo, etagKey } = request;
  const path = request.path.replace(/^\//, '');
  const family = familyForRestPath(path);
  const op = opForRestPath('GET', path);
  const [owner = '', name = ''] = repo.split('/');

  const appToken = await (deps.installationToken ?? getRepoInstallationToken)(owner, name);
  const pool: GitHubQuotaPool = appToken === null ? 'user' : 'app';
  assertGitHubCallAllowed(caller, pool, 'rest');
  const token = appToken ?? await (deps.userToken ?? getGhUserToken)();
  if (token === null) throw new Error(`GitHub REST ${op}: no GitHub App installation on ${repo} and no gh login`);

  const known = etagKey === undefined ? undefined : etags.get(etagKey);
  return withGitHubTimeout(`GET ${op}`, async (signal) => {
    const response = await gitHubFetch(deps.fetchImpl ?? fetch, `${GITHUB_API_ORIGIN}/${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'overdeck',
        ...(known === undefined ? {} : { 'If-None-Match': known }),
      },
      signal,
    });
    const notModified = response.status === 304;
    const errorText = response.ok || notModified ? undefined : await response.text().catch(() => undefined);
    if (appToken !== null) forgetRefusedInstallationToken(appToken, response.status, errorText);
    const pause = await recordRestResponse({
      caller, pool, path, method: 'GET', errorText,
      // A 304 is an answer, not a failure, and GitHub does not charge for it (checkpoint C-2).
      response: { ok: response.ok || notModified, status: response.status, headers: response.headers },
      cost: notModified ? 0 : 1,
    });
    if (pause) throw new GitHubRateLimitedError(pause);
    if (notModified) return { status: 304 as const };
    if (response.status === 404) return { status: 404 as const };
    if (response.status !== 200) {
      if (response.status === 401 && pool === 'user') noteGhTokenRefused(token);
      throw new Error(`GitHub REST ${response.status} ${op}`);
    }
    const body = await response.json() as T;
    const etag = response.headers.get('etag') ?? undefined;
    if (etagKey !== undefined && etag !== undefined && request.deferEtag !== true) etags.set(etagKey, etag);
    return { status: 200 as const, body, ...(etag === undefined ? {} : { etag }), nextPath: nextPathOf(response.headers) };
  }, { caller, ledger: { kind: 'call', caller, pool, bucket: 'rest', cost: 0, estimated: false, outcome: 'ok', family, op }, limit: { pool, bucket: 'rest', family } });
}
