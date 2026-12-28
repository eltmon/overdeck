/**
 * PAN-4264: per-repo notes about the GitHub App, in
 * `~/.overdeck/github-quota/repo-notes.json`.
 *
 * A 404 from an App REST issue listing means the App is not installed on that
 * repo (krux). The repo is marked `appInstalled: false` for 6 hours, so
 * membership refreshes stop spending four failed App calls per refresh and
 * list its issues through the gh user token instead. The first 404 per repo
 * per TTL logs one warning; `pan doctor github-quota` lists the repo.
 */

import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getGitHubQuotaDir } from './ledger.js';

export const APP_NOT_INSTALLED_TTL_MS = 6 * 60 * 60_000;

export interface AppMissingRepo {
  repo: string;
  /** ISO time the 404 was seen. */
  checkedAt: string;
  /** ISO time the App path is tried again. */
  expiresAt: string;
}

interface RepoNote {
  appInstalled: false;
  checkedAt: string;
  expiresAt: string;
  /** What the App's lists said when GitHub answered for this repository (PAN-7657). */
  lists?: string;
}

let notes: Map<string, RepoNote> | null = null;
let notesDir: string | null = null;
/** mtime and size of the file the in-memory notes were read from ('missing' when absent). */
let notesStamp: string | null = null;

function repoNotesFile(): string {
  return join(getGitHubQuotaDir(), 'repo-notes.json');
}

function fileStamp(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * The in-memory notes, read from disk again whenever the file changes
 * (PAN-5153): `pan doctor` clears a note in its own process, and the
 * dashboard must pick that up instead of waiting out the 6-hour TTL. The
 * check is one stat call.
 */
function loadNotes(): Map<string, RepoNote> {
  const dir = getGitHubQuotaDir();
  const stamp = fileStamp(repoNotesFile());
  // While they are written, those on disk are the older ones.
  if (notes && notesDir === dir && (writing || notesStamp === stamp)) return notes;
  notes = new Map();
  notesDir = dir;
  notesStamp = stamp;
  try {
    const parsed = JSON.parse(readFileSync(repoNotesFile(), 'utf8')) as { repos?: Record<string, RepoNote> };
    for (const [repo, note] of Object.entries(parsed.repos ?? {})) {
      if (note && note.appInstalled === false && typeof note.expiresAt === 'string') notes.set(repo, note);
    }
  } catch {
    // No notes yet.
  }
  return notes;
}

function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

/** True while `owner/repo` is marked as having no App installation. */
export function isAppMarkedNotInstalled(owner: string, repo: string, nowMs: number = Date.now()): boolean {
  const note = loadNotes().get(repoKey(owner, repo));
  return note !== undefined && Date.parse(note.expiresAt) > nowMs;
}

/** Whether GitHub said "not installed" for `owner/repo` while the App's lists said the same as now. */
export function wasNotInstalledUnder(owner: string, repo: string, lists: string): boolean {
  return loadNotes().get(repoKey(owner, repo))?.lists === lists;
}

/**
 * Mark `owner/repo` as having no App installation for the TTL. Never throws. `lists`: what the App's lists said.
 * `until`: the lists alone say so, and are good until then.
 */
export function markAppNotInstalled(owner: string, repo: string, nowMs: number = Date.now(), { lists, until }: { lists?: string | undefined; until?: number } = {}): void {
  try {
    const key = repoKey(owner, repo);
    const map = loadNotes();
    const current = map.get(key);
    if (current && Date.parse(current.expiresAt) > nowMs) return;
    map.set(key, {
      appInstalled: false,
      checkedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(until ?? nowMs + APP_NOT_INSTALLED_TTL_MS).toISOString(),
      ...(lists === undefined ? {} : { lists }),
    });
    if (until === undefined) console.warn(`[github-app] GitHub App is not installed on ${owner}/${repo}; Overdeck acts as the gh user there`);
    persistNotes();
  } catch {
    // NFR-2: bookkeeping never fails the refresh.
  }
}

/**
 * PAN-5153: forget the "not installed" note for `owner/repo`, so the next
 * installation lookup asks GitHub again. Never throws.
 */
export function clearAppNotInstalled(owner: string, repo: string): void {
  try {
    const map = loadNotes();
    if (!map.delete(repoKey(owner, repo))) return;
    persistNotes();
  } catch {
    // Bookkeeping never fails the caller.
  }
}

/** Forget the notes of the repositories that have the App by now: the newer answer counts, also when both have run out. Never throws. */
export function clearAppNotesOf(isInstalled: (owner: string, repo: string) => boolean): void {
  try {
    const map = loadNotes();
    const outdated = [...map.keys()].filter((key) => isInstalled(...key.split('/') as [string, string]));
    for (const key of outdated) map.delete(key);
    if (outdated.length > 0) persistNotes();
  } catch {
    // Bookkeeping never fails the caller.
  }
}

/** Forget every note. Never throws. */
export function clearAppNotes(): void {
  try {
    const map = loadNotes();
    if (map.size === 0) return;
    map.clear();
    persistNotes();
  } catch {
    // Bookkeeping never fails the caller.
  }
}

let persistSeq = 0;
let isUnsaved = false;
let writing: Promise<void> | null = null;

/** Write the notes to disk in the background (atomic rename). Never throws. */
function persistNotes(): void {
  isUnsaved = true;
  // One write after the other: of ten at once, the last to end would win, with the notes that it had when it began.
  if (writing) return;
  const run = write().catch(() => undefined).finally(() => {
    if (writing !== run) return;
    writing = null;
    // Noted after the last look of the loop.
    if (isUnsaved) persistNotes();
  });
  writing = run;
}

async function write(): Promise<void> {
  while (isUnsaved) {
    isUnsaved = false;
    const map = notes;
    if (!map) return;
    const file = repoNotesFile();
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${persistSeq++}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ repos: Object.fromEntries(map) }, null, 2)}\n`);
    await rename(tmp, file);
    if (notes === map) notesStamp = fileStamp(file);
  }
}

/** Repos currently marked as missing the App, read from disk (for doctor). */
export function readAppMissingRepos(nowMs: number = Date.now()): AppMissingRepo[] {
  try {
    const parsed = JSON.parse(readFileSync(repoNotesFile(), 'utf8')) as { repos?: Record<string, RepoNote> };
    return Object.entries(parsed.repos ?? {})
      .filter(([, note]) => note?.appInstalled === false && Date.parse(note.expiresAt) > nowMs)
      .map(([repo, note]) => ({ repo, checkedAt: note.checkedAt, expiresAt: note.expiresAt }));
  } catch {
    return [];
  }
}

/** Resolve once no write is under way (tests only): before a test removes its home. */
export async function flushRepoNotesForTests(): Promise<void> {
  while (writing) await writing;
}

/** Forget the in-memory notes (tests only). */
export function resetRepoNotesForTests(): void {
  notes = null;
  notesDir = null;
  notesStamp = null;
  isUnsaved = false;
  writing = null;
}
