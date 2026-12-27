/**
 * Per-repository GitHub App installation discovery (PAN-5153).
 *
 * One App can be installed on many owners. This module answers "which
 * installation covers owner/repo" with the App JWT, so a repository the App is
 * not installed on routes to the gh user instead of failing on the home
 * installation's token.
 *
 * - The App's own listing (`GET /app/installations`) answers for every account
 *   that gave the App all its repositories (PAN-7396). Only a repository the
 *   listing does not settle is asked about by itself: the App may see selected
 *   repositories, or the account may have been renamed.
 * - A positive answer is kept on disk for 24 hours (`installation-cache.ts`).
 *   Concurrent callers share one request.
 * - A 404 is recorded in repo notes (`github-quota/repo-notes.json`), which
 *   persist "not installed" for 6 hours.
 * - Any other failure throws from `resolveRepoInstallationId` and is never
 *   stored; `appCoversRepo` treats it as "covered" so a network failure keeps
 *   the App path (NFR-1).
 * - The lookups use the App JWT and count against no quota.
 */

import {
  generateAppJwt,
  getInstallationAccessToken,
  refreshInstallationPermissions,
  isGitHubAppConfigured,
  loadGitHubAppConfig,
  withGitHubTimeout,
  type GitHubAppConfig,
} from './github-app-auth.js';
import {
  cachedInstallationId,
  clearInstallationCache,
  forgetInstallation,
  installationListingDue,
  storeInstallationListing,
  storeRepoInstallation,
} from './github-quota/installation-cache.js';
import { isNoAnswer } from './github-quota/no-answer.js';
import { isAppMarkedNotInstalled, markAppNotInstalled } from './github-quota/repo-notes.js';
import { appAuthFetch } from './github-quota/rest-meter.js';

const LISTING_PAGE_SIZE = 100;

export interface RepoInstallationDeps {
  isConfigured?: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  loadConfig?: () => GitHubAppConfig | null;
  makeJwt?: (appId: string, privateKey: string) => string;
}

/** Lookups under way, by lowercase owner/repo. */
const lookups = new Map<string, Promise<string | null>>();
let listing: Promise<void> | null = null;

/** Forget every known installation id (used by `pan doctor`'s fresh check and by tests). */
export function resetRepoInstallationCache(): void {
  lookups.clear();
  listing = null;
  clearInstallationCache();
}

/** `/repos/{owner}/{repo}/...` → { owner, repo }; any other path → null. */
export function repoFromApiPath(path: string): { owner: string; repo: string } | null {
  const match = /^\/repos\/([^/?#]+)\/([^/?#]+)/.exec(path);
  if (!match) return null;
  return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]) };
}

/** One App-JWT GET: the status, and the body of a 200. */
async function appJwtGet<T>(operation: string, path: string, config: GitHubAppConfig, deps: RepoInstallationDeps): Promise<{ status: number; body: T | null }> {
  const jwt = (deps.makeJwt ?? generateAppJwt)(config.appId, config.privateKey);
  return withGitHubTimeout(operation, async (signal) => {
    const response = await appAuthFetch(path, {
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'overdeck',
      },
      signal,
    }, deps.fetchImpl);
    return { status: response.status, body: response.status === 200 ? await response.json() as T : null };
  });
}

interface InstallationRow {
  id: number;
  account?: { login?: string } | null;
  repository_selection?: string;
  suspended_at?: string | null;
}

/** Take the App's own listing. A refusal stores nothing; without an answer it throws. */
async function listInstallations(config: GitHubAppConfig, deps: RepoInstallationDeps): Promise<void> {
  const owners = new Map<string, string>();
  for (let page = 1; ; page += 1) {
    const { body } = await appJwtGet<InstallationRow[]>(
      'GET app installations', `/app/installations?per_page=${LISTING_PAGE_SIZE}&page=${page}`, config, deps,
    );
    if (!Array.isArray(body)) return;
    for (const row of body) {
      if (row.repository_selection === 'all' && !row.suspended_at && row.account?.login) owners.set(row.account.login, String(row.id));
    }
    if (body.length < LISTING_PAGE_SIZE) break;
  }
  storeInstallationListing(config.appId, owners, (deps.now ?? Date.now)());
}

async function lookUpInstallationId(
  owner: string,
  repo: string,
  config: GitHubAppConfig,
  deps: RepoInstallationDeps,
): Promise<string | null> {
  const now = deps.now ?? Date.now;
  if (installationListingDue(config.appId, now())) {
    listing ??= listInstallations(config, deps).finally(() => { listing = null; });
    await listing;
    const listed = cachedInstallationId(config.appId, owner, repo, now());
    if (listed !== null) return listed;
  }
  const { status, body } = await appJwtGet<{ id?: unknown }>('GET repo installation', `/repos/${owner}/${repo}/installation`, config, deps);
  if (status === 404) {
    markAppNotInstalled(owner, repo, now());
    return null;
  }
  if (status !== 200) throw new Error(`GitHub App installation lookup for ${owner}/${repo} failed: ${status}`);
  if (body?.id === undefined || body.id === null) {
    throw new Error(`GitHub App installation lookup for ${owner}/${repo} returned no id`);
  }
  const id = String(body.id);
  storeRepoInstallation(config.appId, owner, repo, id, now());
  return id;
}

/**
 * The installation id that covers owner/repo, or null when the App is not
 * installed there. Throws on any failure other than 404.
 */
export async function resolveRepoInstallationId(
  owner: string,
  repo: string,
  deps: RepoInstallationDeps = {},
): Promise<string | null> {
  if (!(deps.isConfigured ?? isGitHubAppConfigured)()) return null;
  const nowMs = (deps.now ?? Date.now)();
  if (isAppMarkedNotInstalled(owner, repo, nowMs)) return null;
  const config = (deps.loadConfig ?? loadGitHubAppConfig)();
  if (!config) return null;
  const cached = cachedInstallationId(config.appId, owner, repo, nowMs);
  if (cached !== null) return cached;

  const key = `${owner}/${repo}`.toLowerCase();
  const running = lookups.get(key);
  if (running) return running;
  const lookup = lookUpInstallationId(owner, repo, config, deps)
    .finally(() => { if (lookups.get(key) === lookup) lookups.delete(key); });
  lookups.set(key, lookup);
  return lookup;
}

/** True when the App covers owner/repo. Never throws: a lookup failure returns isConfigured(). */
export async function appCoversRepo(
  owner: string,
  repo: string,
  deps: RepoInstallationDeps = {},
): Promise<boolean> {
  try {
    return (await resolveRepoInstallationId(owner, repo, deps)) !== null;
  } catch {
    return (deps.isConfigured ?? isGitHubAppConfigured)();
  }
}

/** Mint for `id`; null when GitHub no longer knows it: the App was removed or installed anew. */
async function tokenOrForget(id: string, deps: RepoInstallationDeps): Promise<string | null> {
  try {
    return await getInstallationAccessToken(id);
  } catch (error) {
    const appId = (deps.loadConfig ?? loadGitHubAppConfig)()?.appId;
    if (!appId || !(error instanceof Error) || !error.message.startsWith('Failed to generate installation token: 404')) throw error;
    forgetInstallation(appId, id);
    return null;
  }
}

/**
 * A token for the installation that covers owner/repo; null when the App is
 * not configured or not installed there; the home installation's token when
 * GitHub refuses the lookup (NFR-1). Without an answer it throws: with the wrong
 * installation's token a repository would read as missing (PAN-7396).
 */
export async function getRepoInstallationToken(
  owner: string,
  repo: string,
  deps: RepoInstallationDeps = {},
): Promise<string | null> {
  if (!(deps.isConfigured ?? isGitHubAppConfigured)()) return null;
  let id: string | null;
  try {
    id = await resolveRepoInstallationId(owner, repo, deps);
    if (id === null) return null;
    const token = await tokenOrForget(id, deps);
    if (token !== null) return token;
    id = await resolveRepoInstallationId(owner, repo, deps);
  } catch (error) {
    if (isNoAnswer(error) || !(error instanceof Error) || !error.message.startsWith('GitHub App installation lookup')) throw error;
    return getInstallationAccessToken();
  }
  return id === null ? null : getInstallationAccessToken(id);
}

/** PAN-7580: the App's permissions in owner/repo as GitHub knows them now, or null when the App does not cover it. */
export async function refreshRepoInstallationPermissions(owner: string, repo: string): Promise<Record<string, string> | null> {
  const id = await resolveRepoInstallationId(owner, repo);
  return id === null ? null : refreshInstallationPermissions(id);
}

/** The token for an App REST path: the covering installation's token, else the home installation's. */
export async function installationTokenForApiPath(path: string): Promise<string> {
  const target = repoFromApiPath(path);
  const token = target ? await getRepoInstallationToken(target.owner, target.repo) : null;
  return token ?? getInstallationAccessToken();
}
