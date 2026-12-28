/**
 * Per-repository GitHub App installation discovery (PAN-5153).
 *
 * One App can be installed on many owners. This module answers "which
 * installation covers owner/repo" with the App JWT, so a repository the App is
 * not installed on routes to the gh user instead of failing on the home
 * installation's token.
 *
 * - Two lists answer for all repositories, and are read every 6 hours: the App's
 *   installations (`GET /app/installations`, PAN-7396), and the repositories of
 *   each one that has only selected ones (`GET /installation/repositories`,
 *   PAN-7657). A repository in neither is asked about by itself once, because its
 *   account may have been renamed. That answer holds while the lists say the same.
 * - The lists know the name of now. With it, which the regular question brings, a
 *   renamed repository is found, also after a "no" under its old name (PAN-7743).
 * - A hint for all repositories asks for none by itself (`appSeemsToCover`).
 * - In the first 10 minutes of the server what was known last counts, so that a
 *   start does not ask for it (`start-wait.ts`).
 * - GitHub's events about the App forget all of it (`forgetAppInstallations`).
 * - A positive answer is kept on disk for 24 hours (`installation-cache.ts`).
 *   Concurrent callers share one request.
 * - A 404 is recorded in repo notes (`github-quota/repo-notes.json`), which
 *   persist "not installed" for 6 hours.
 * - Any other failure throws from `resolveRepoInstallationId` and is never
 *   stored; `appCoversRepo` treats it as "covered" so a network failure keeps
 *   the App path (NFR-1).
 * - The lookups use the App JWT and count against no quota. The list of
 *   repositories needs the token of its installation, and costs one request of it.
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
  installationLists,
  lastInstallationId,
  storeInstallationListing,
  storeRepoInstallation,
} from './github-quota/installation-cache.js';
import { withDefaultGitHubCaller } from './github-quota/caller-context.js';
import { isNoAnswer } from './github-quota/no-answer.js';
import { clearAppNotes, clearAppNotesOf, clearAppNotInstalled, isAppMarkedNotInstalled, markAppNotInstalled, wasNotInstalledUnder } from './github-quota/repo-notes.js';
import { appAuthFetch } from './github-quota/rest-meter.js';
import { goodSince } from './github-quota/start-wait.js';
import { gitHubLocalState } from './github-state/local-state.js';

const LISTING_PAGE_SIZE = 100;
/** After a list that got no answer. */
const LISTING_RETRY_MS = 15 * 60_000;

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
/** Goes up when GitHub says that something changed: an answer from before that is not kept. */
let generation = 0;

/** Forget every known installation id (used by `pan doctor`'s fresh check and by tests). */
export function resetRepoInstallationCache(): void {
  lookups.clear();
  listing = null;
  clearInstallationCache();
}

/** GitHub said that the App was installed, removed or given other repositories: ask again for all. */
export function forgetAppInstallations(): void {
  generation += 1;
  resetRepoInstallationCache();
  clearAppNotes();
}

/** `/repos/{owner}/{repo}/...` → { owner, repo }; any other path → null. */
export function repoFromApiPath(path: string): { owner: string; repo: string } | null {
  const match = /^\/repos\/([^/?#]+)\/([^/?#]+)/.exec(path);
  if (!match) return null;
  return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]) };
}

/** One GET with the App's JWT, or with the token of an installation: the status, and the body of a 200. */
async function appGet<T>(operation: string, path: string, config: GitHubAppConfig, deps: RepoInstallationDeps, installationToken?: string): Promise<{ status: number; body: T | null }> {
  const jwt = installationToken ?? (deps.makeJwt ?? generateAppJwt)(config.appId, config.privateKey);
  return withGitHubTimeout(operation, async (signal) => {
    const response = await appAuthFetch(path, {
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'overdeck',
      },
      signal,
    }, deps.fetchImpl, installationToken === undefined ? 0 : 1);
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
  const began = generation;
  const owners = new Map<string, string>();
  const selected: string[] = [];
  for (let page = 1; ; page += 1) {
    const { body } = await appGet<InstallationRow[]>(
      'GET app installations', `/app/installations?per_page=${LISTING_PAGE_SIZE}&page=${page}`, config, deps,
    );
    if (!Array.isArray(body)) return;
    for (const row of body) {
      if (row.suspended_at) continue;
      if (row.repository_selection === 'all' && row.account?.login) owners.set(row.account.login, String(row.id));
      else if (row.repository_selection === 'selected') selected.push(String(row.id));
    }
    if (body.length < LISTING_PAGE_SIZE) break;
  }
  let repositories: Map<string, string> | null = new Map();
  let goodForMs: number | undefined;
  for (const id of selected) {
    const names = await listRepositories(id, config, deps);
    if (Array.isArray(names)) for (const name of names) repositories?.set(name, id);
    else repositories = null;
    if (names === 'no answer') goodForMs = LISTING_RETRY_MS;
  }
  if (began !== generation) return;
  storeInstallationListing(config.appId, owners, repositories, (deps.now ?? Date.now)(), goodForMs);
  clearAppNotesOf((owner, repo) => cachedInstallationId(config.appId, owner, repo, (deps.now ?? Date.now)()) !== null);
}

/** The repositories of an installation that has only selected ones. Never rejects: the first list and the question for a single repository say enough. */
async function listRepositories(id: string, config: GitHubAppConfig, deps: RepoInstallationDeps): Promise<string[] | 'refused' | 'no answer'> {
  try {
    const token = await getInstallationAccessToken(id);
    const names: string[] = [];
    for (let page = 1; ; page += 1) {
      const { body } = await appGet<{ repositories?: Array<{ full_name?: string }> }>(
        'GET installation repositories', `/installation/repositories?per_page=${LISTING_PAGE_SIZE}&page=${page}`, config, deps, token,
      );
      if (!Array.isArray(body?.repositories)) return 'refused';
      names.push(...body.repositories.flatMap(({ full_name: name }) => name ?? []));
      if (body.repositories.length < LISTING_PAGE_SIZE) return names;
    }
  } catch (error) {
    return isNoAnswer(error) ? 'no answer' : 'refused';
  }
}

function readLists(config: GitHubAppConfig, deps: RepoInstallationDeps): Promise<void> {
  listing ??= listInstallations(config, deps).finally(() => { listing = null; });
  return listing;
}

/**
 * PAN-7743: the lists name each repository as it is called now, and the regular question brings that name. So a renamed one
 * is found, whatever was noted under its old name. That it is not found says nothing: the name can be older than the lists.
 */
function underPresentName(appId: string, owner: string, repo: string, nowMs: number): string | null {
  const nameNow = gitHubLocalState()?.defaultBranch(`${owner}/${repo}`)?.value.nameOnGitHub;
  if (!nameNow || nameNow.toLowerCase() === `${owner}/${repo}`.toLowerCase()) return null;
  const [ownerNow, repoNow] = nameNow.split('/') as [string, string];
  const id = cachedInstallationId(appId, ownerNow, repoNow, nowMs) ?? lastInstallationId(appId, ownerNow, repoNow, goodSince(nowMs));
  if (id !== null) clearAppNotInstalled(owner, repo);
  return id;
}

/** Without a question: the installation, null when the App is known not to be there, undefined when nobody knows. */
function knownAnswer(appId: string, owner: string, repo: string, nowMs: number): string | null | undefined {
  const renamed = underPresentName(appId, owner, repo, nowMs);
  if (renamed !== null) return renamed;
  if (isAppMarkedNotInstalled(owner, repo, nowMs)) return null;
  const cached = cachedInstallationId(appId, owner, repo, nowMs);
  if (cached !== null) return cached;
  const sinceMs = goodSince(nowMs);
  if (sinceMs >= nowMs) return undefined;
  // What ran out while the server was off. A note is always the newer one: it goes when the App is found.
  if (isAppMarkedNotInstalled(owner, repo, sinceMs)) return null;
  return lastInstallationId(appId, owner, repo, sinceMs) ?? undefined;
}

async function lookUpInstallationId(
  owner: string,
  repo: string,
  config: GitHubAppConfig,
  deps: RepoInstallationDeps,
): Promise<string | null> {
  const now = deps.now ?? Date.now;
  const began = generation;
  if (installationListingDue(config.appId, now())) {
    await readLists(config, deps);
    const listed = cachedInstallationId(config.appId, owner, repo, now()) ?? underPresentName(config.appId, owner, repo, now());
    if (listed !== null) return listed;
  }
  const lists = installationLists(config.appId, now());
  if (lists && wasNotInstalledUnder(owner, repo, lists.mark)) {
    markAppNotInstalled(owner, repo, now(), { lists: lists.mark, until: lists.until });
    return null;
  }
  const { status, body } = await appGet<{ id?: unknown }>('GET repo installation', `/repos/${owner}/${repo}/installation`, config, deps);
  if (status === 404) {
    if (began === generation) markAppNotInstalled(owner, repo, now(), { lists: lists?.mark });
    return null;
  }
  if (status !== 200) throw new Error(`GitHub App installation lookup for ${owner}/${repo} failed: ${status}`);
  if (body?.id === undefined || body.id === null) {
    throw new Error(`GitHub App installation lookup for ${owner}/${repo} returned no id`);
  }
  const id = String(body.id);
  if (began !== generation) return id;
  storeRepoInstallation(config.appId, owner, repo, id, now());
  clearAppNotInstalled(owner, repo);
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
  const config = (deps.loadConfig ?? loadGitHubAppConfig)();
  if (!config) return null;
  const known = knownAnswer(config.appId, owner, repo, (deps.now ?? Date.now)());
  if (known !== undefined) return known;

  const key = `${owner}/${repo}`.toLowerCase();
  const running = lookups.get(key);
  if (running) return running;
  // Only where nobody named it: `agent` and `cli` are deliberate by their name, and a look called otherwise could be refused.
  const lookup = withDefaultGitHubCaller('github-app', () => lookUpInstallationId(owner, repo, config, deps))
    .finally(() => { if (lookups.get(key) === lookup) lookups.delete(key); });
  lookups.set(key, lookup);
  return lookup;
}

/**
 * PAN-7743: whether the App covers owner/repo as far as is known. Two lists answer for all, however many there are; only
 * when one of them cannot be read is this one repository asked about. For what looks at every project again and again: the
 * hint whether events arrive, and the page that shows who acts on each repository. A "no" can be wrong until the lists are
 * read again, and is stored nowhere. Whoever acts on the answer asks `resolveRepoInstallationId` or `appCoversRepo`. Throws
 * without an answer.
 */
export async function appSeemsToCover(owner: string, repo: string, deps: RepoInstallationDeps = {}): Promise<boolean> {
  if (!(deps.isConfigured ?? isGitHubAppConfigured)()) return false;
  const config = (deps.loadConfig ?? loadGitHubAppConfig)();
  if (!config) return false;
  const now = deps.now ?? Date.now;
  let known = knownAnswer(config.appId, owner, repo, now());
  // In the first 10 minutes of the server lists that ran out still count. Those that were never read are read.
  if (known === undefined && installationListingDue(config.appId, goodSince(now()))) {
    await withDefaultGitHubCaller('github-app', () => readLists(config, deps));
    known = knownAnswer(config.appId, owner, repo, now());
  }
  if (known !== undefined) return known !== null;
  // Without one of the lists they say nothing about a repository that they do not name.
  return installationLists(config.appId, goodSince(now())) === null && await resolveRepoInstallationId(owner, repo, deps) !== null;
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
