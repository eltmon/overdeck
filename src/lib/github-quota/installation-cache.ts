/**
 * PAN-7396: which App installation covers a repository, kept on disk in
 * `~/.overdeck/github-quota/app-installations.json` for 24 hours, so a restart
 * or a CLI command asks GitHub nothing. "Not installed" lives in repo notes.
 *
 * `owners` holds the installations that cover every repository of an account;
 * `repos` the answers for single repositories. The file belongs to one App: one
 * written for another App counts as empty. Only answers from GitHub are stored.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGitHubQuotaDir } from './ledger.js';

export const APP_INSTALLATION_TTL_MS = 24 * 60 * 60_000;

interface Installation {
  id: string;
  expiresAt: string;
}

interface InstallationFile {
  appId: string;
  /** When the App-level listing is due again; absent before the first one. */
  listedUntil?: string;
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

export function installationListingDue(appId: string, nowMs: number): boolean {
  const { listedUntil } = load(appId);
  return listedUntil === undefined || Date.parse(listedUntil) <= nowMs;
}

/** Store a complete App-level listing: account login → installation id. */
export function storeInstallationListing(appId: string, owners: ReadonlyMap<string, string>, nowMs: number): void {
  const expiresAt = new Date(nowMs + APP_INSTALLATION_TTL_MS).toISOString();
  save({
    ...load(appId),
    listedUntil: expiresAt,
    owners: Object.fromEntries([...owners].map(([login, id]) => [login.toLowerCase(), { id, expiresAt }])),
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
