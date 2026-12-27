/**
 * PAN-7396: which App installation covers a repository, kept on disk in
 * `~/.overdeck/github-quota/app-installations.json` for 24 hours, so a restart
 * or a CLI command asks GitHub nothing. "Not installed" lives in repo notes.
 *
 * `owners` holds the installations that cover every repository of an account;
 * `repos` those that the App lists where it has selected ones, and the answers for
 * single repositories. The lists are read again after 6 hours (PAN-7657). `mark`
 * stands for what they said: while it stays, a repository that is in neither, and
 * that GitHub was asked about once, still has no App. The file belongs to one App: one
 * written for another App counts as empty. Only answers from GitHub are stored.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGitHubQuotaDir } from './ledger.js';

export const APP_INSTALLATION_TTL_MS = 24 * 60 * 60_000;
export const APP_LISTING_TTL_MS = 6 * 60 * 60_000;

interface Installation {
  id: string;
  expiresAt: string;
  /** It comes from the App's lists, and goes when they no longer have it. */
  isListed?: true;
}

interface InstallationFile {
  appId: string;
  /** When the App-level listing is due again; absent before the first one. */
  listedUntil?: string;
  /** What the lists said. */
  mark?: string;
  owners: Record<string, Installation>;
  repos: Record<string, Installation>;
}

let memory: { file: string; stamp: string; content: InstallationFile } | null = null;

function cacheFile(): string {
  return join(getGitHubQuotaDir(), 'app-installations.json');
}

function stampOf(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/** The file's content; read again only when another process changed it. */
function load(appId: string): InstallationFile {
  const file = cacheFile();
  const stamp = stampOf(file);
  if (memory?.file !== file || memory.stamp !== stamp) {
    let content: InstallationFile = { appId, owners: {}, repos: {} };
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<InstallationFile>;
      content = { ...parsed, appId: String(parsed.appId), owners: parsed.owners ?? {}, repos: parsed.repos ?? {} };
    } catch {
      // Nothing stored yet, or a torn file: ask GitHub.
    }
    memory = { file, stamp, content };
  }
  return memory.content.appId === appId ? memory.content : { appId, owners: {}, repos: {} };
}

function save(content: InstallationFile): void {
  const file = cacheFile();
  try {
    mkdirSync(getGitHubQuotaDir(), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`);
    renameSync(tmp, file);
  } catch {
    // Without the disk the answer still holds for this process.
  }
  memory = { file, stamp: stampOf(file), content };
}

const live = (entry: Installation | undefined, nowMs: number): string | null =>
  entry && Date.parse(entry.expiresAt) > nowMs ? entry.id : null;

/** The stored installation id for owner/repo, or null when GitHub must be asked. */
export function cachedInstallationId(appId: string, owner: string, repo: string, nowMs: number): string | null {
  const { owners, repos } = load(appId);
  return live(repos[`${owner}/${repo}`.toLowerCase()], nowMs) ?? live(owners[owner.toLowerCase()], nowMs);
}

/** The one that was known last, when it was still good at `sinceMs`: a single answer can be older than what the lists say of the account. */
export function lastInstallationId(appId: string, owner: string, repo: string, sinceMs: number): string | null {
  const { owners, repos } = load(appId);
  const [newest] = [repos[`${owner}/${repo}`.toLowerCase()], owners[owner.toLowerCase()]]
    .filter((entry) => entry !== undefined).sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
  return live(newest, sinceMs);
}

export function installationListingDue(appId: string, nowMs: number): boolean {
  const { listedUntil } = load(appId);
  return listedUntil === undefined || Date.parse(listedUntil) <= nowMs;
}

/** What the lists said, and until when that holds; null while they are due or could not be read. */
export function installationLists(appId: string, nowMs: number): { mark: string; until: number } | null {
  const { listedUntil, mark } = load(appId);
  const until = Date.parse(listedUntil ?? '');
  return mark !== undefined && until > nowMs ? { mark, until } : null;
}

/** Store the lists: account login → installation id, and `owner/repo` → installation id, null when that one could not be read. `goodForMs`: until they are read again. */
export function storeInstallationListing(appId: string, owners: ReadonlyMap<string, string>, repositories: ReadonlyMap<string, string> | null, nowMs: number, goodForMs = APP_LISTING_TTL_MS): void {
  const expiresAt = new Date(nowMs + APP_INSTALLATION_TTL_MS).toISOString();
  const byName = (entries: ReadonlyMap<string, string>) => [...entries].map(([name, id]) => [name.toLowerCase(), id] as const).sort(([a], [b]) => a.localeCompare(b));
  const single = Object.entries(load(appId).repos).filter(([, { isListed }]) => !isListed || !repositories);
  save({
    appId,
    listedUntil: new Date(nowMs + goodForMs).toISOString(),
    // Without the second list nothing says that a repository is in neither.
    ...(repositories ? { mark: createHash('sha256').update(JSON.stringify([byName(owners), byName(repositories)])).digest('hex').slice(0, 16) } : {}),
    owners: Object.fromEntries(byName(owners).map(([login, id]) => [login, { id, expiresAt }])),
    repos: Object.fromEntries([...single, ...byName(repositories ?? new Map()).map(([name, id]) => [name, { id, expiresAt, isListed: true as const }] as const)]),
  });
}

export function storeRepoInstallation(appId: string, owner: string, repo: string, id: string, nowMs: number): void {
  const content = load(appId);
  const expiresAt = new Date(nowMs + APP_INSTALLATION_TTL_MS).toISOString();
  save({ ...content, repos: { ...content.repos, [`${owner}/${repo}`.toLowerCase()]: { id, expiresAt } } });
}

/** Forget one installation GitHub no longer knows, and take a new listing. */
export function forgetInstallation(appId: string, id: string): void {
  const { owners, repos } = load(appId);
  const without = (entries: Record<string, Installation>) =>
    Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.id !== id));
  save({ appId, owners: without(owners), repos: without(repos) });
}

export function clearInstallationCache(): void {
  memory = null;
  try {
    rmSync(cacheFile(), { force: true });
  } catch {
    // Bookkeeping never fails the caller.
  }
}
