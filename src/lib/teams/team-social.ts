/**
 * Team notes and per-person social state of shared projects (PRD PAN-6521 D-3).
 *
 * Two files under `${OVERDECK_HOME}`, both mode 0600:
 *
 * - `team-notes.jsonl`: append-only, one JSON note per line. A note is plain text a person wrote on a task
 *   (`<projectKey>/<ISSUE-ID>`). Notes are never edited or deleted. A line that does not parse (torn by a crash
 *   mid-write) is skipped on read, never repaired, as in `team-audit.ts`. Parsed notes are kept in a process
 *   cache that is refreshed whenever the file's `(size, mtimeMs)` changes. Appends run on one serialized promise
 *   chain, so two posts with the same `(author, clientNoteId)` store one note: the second finds the first.
 * - `team-social.json`: `{ v: 1, principals: { <principal key>: { presenceOptIn, follows, pins, snoozes,
 *   notifications } } }`. Written temp file then `rename`; every read-modify-write runs on one serialized promise
 *   chain. A corrupt or unreadable file is never replaced: every read throws an Error naming the path, and every
 *   update reads first, so an update refuses too and writes nothing.
 *
 * Why files and not overdeck.db: notes and subscriptions are not derivable from git, the tracker or the PR, and
 * overdeck.db is a rebuildable cache. Same reasoning as `team-links.json` and `team-ownership.json`.
 *
 * Primary process only (NFR-4): only the primary dashboard process reads and writes these files. There is no
 * cross-process lock. Both stores load on first use; there is no prime at dashboard start.
 *
 * Notes are for people. No agent door reads this module (D-11).
 *
 * Imports only Node built-ins and `../paths.js`; `fs/promises` only.
 */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

export const TEAM_NOTES_FILENAME = 'team-notes.jsonl';
export const TEAM_SOCIAL_FILENAME = 'team-social.json';
export const NOTE_MAX_CHARS = 4000;
export const MAX_NOTIFICATIONS_PER_PRINCIPAL = 200;
export const MAX_PINS_PER_PRINCIPAL = 20;

/** `operator` for the host operator, `member:<userId>` for a teammate (the account-service user id). */
export type SocialPrincipalKey = 'operator' | `member:${string}`;

export interface TeamNote {
  v: 1;
  id: string;
  /** The client's idempotency key: a retried post with the same author and clientNoteId finds the stored note. */
  clientNoteId: string;
  projectKey: string;
  /** Upper-cased. */
  issueId: string;
  author: SocialPrincipalKey;
  /** The author's login when the note was written; display fallback only. */
  authorLogin: string | null;
  body: string;
  mentions: SocialPrincipalKey[];
  /** ISO 8601. */
  createdAt: string;
}

export interface TeamNotification {
  id: string;
  noteId: string;
  projectKey: string;
  issueId: string;
  reason: 'mention' | 'follow';
  createdAt: string;
  readAt: string | null;
}

export interface PrincipalSocialState {
  presenceOptIn: boolean;
  /** Task key -> followedAt (ISO). */
  follows: Record<string, string>;
  /** Task key -> pinnedAt (ISO). */
  pins: Record<string, string>;
  /** Task key -> until (ISO). */
  snoozes: Record<string, string>;
  /** Newest last; at most MAX_NOTIFICATIONS_PER_PRINCIPAL. */
  notifications: TeamNotification[];
}

export interface TeamSocialFile {
  v: 1;
  principals: Record<string, PrincipalSocialState>;
}

export function taskKey(projectKey: string, issueId: string): string {
  return `${projectKey}/${issueId.toUpperCase()}`;
}

export function emptyPrincipalState(): PrincipalSocialState {
  return { presenceOptIn: false, follows: {}, pins: {}, snoozes: {}, notifications: [] };
}

/** Absolute path of the notes file under the current OVERDECK_HOME. */
export function teamNotesPath(): string {
  return join(getOverdeckHome(), TEAM_NOTES_FILENAME);
}

/** Absolute path of the social state file under the current OVERDECK_HOME. */
export function teamSocialPath(): string {
  return join(getOverdeckHome(), TEAM_SOCIAL_FILENAME);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

function isPrincipalKey(value: unknown): value is SocialPrincipalKey {
  return value === 'operator' || (typeof value === 'string' && value.startsWith('member:') && value.length > 'member:'.length);
}

// ---------------------------------------------------------------------------------------------------------------
// Notes: team-notes.jsonl
// ---------------------------------------------------------------------------------------------------------------

function isTeamNote(value: unknown): value is TeamNote {
  if (typeof value !== 'object' || value === null) return false;
  const note = value as Record<string, unknown>;
  return (
    note.v === 1 &&
    typeof note.id === 'string' &&
    typeof note.clientNoteId === 'string' &&
    typeof note.projectKey === 'string' &&
    typeof note.issueId === 'string' &&
    isPrincipalKey(note.author) &&
    (note.authorLogin === null || typeof note.authorLogin === 'string') &&
    typeof note.body === 'string' &&
    Array.isArray(note.mentions) &&
    note.mentions.every(isPrincipalKey) &&
    typeof note.createdAt === 'string'
  );
}

interface NotesCache {
  path: string;
  size: number;
  mtimeMs: number;
  /** False when the file's last byte is not a newline (a torn final line): the next append starts a new line first. */
  endsWithNewline: boolean;
  notes: TeamNote[];
}

let notesCache: NotesCache | undefined;
let notesChain: Promise<unknown> = Promise.resolve();

/** Every well-formed note in file order; a missing file has none, and a line that does not parse is skipped. */
async function loadNotes(): Promise<NotesCache> {
  const path = teamNotesPath();
  let info: { size: number; mtimeMs: number };
  try {
    info = await stat(path);
  } catch (error) {
    if (isMissing(error)) {
      notesCache = { path, size: 0, mtimeMs: 0, endsWithNewline: true, notes: [] };
      return notesCache;
    }
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  if (notesCache && notesCache.path === path && notesCache.size === info.size && notesCache.mtimeMs === info.mtimeMs) return notesCache;
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      notesCache = { path, size: 0, mtimeMs: 0, endsWithNewline: true, notes: [] };
      return notesCache;
    }
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  const notes: TeamNote[] = [];
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isTeamNote(parsed)) notes.push(parsed);
    } catch {
      // A line torn by a crash mid-write is skipped, never repaired.
    }
  }
  notesCache = { path, size: info.size, mtimeMs: info.mtimeMs, endsWithNewline: raw === '' || raw.endsWith('\n'), notes };
  return notesCache;
}

/** Notes of one task, oldest first. A missing file has none; a line that does not parse is skipped. */
export async function readTaskNotes(projectKey: string, issueId: string): Promise<TeamNote[]> {
  await notesChain;
  const upper = issueId.toUpperCase();
  const { notes } = await loadNotes();
  return notes.filter((note) => note.projectKey === projectKey && note.issueId === upper);
}

export async function findTeamNote(noteId: string): Promise<TeamNote | null> {
  await notesChain;
  const { notes } = await loadNotes();
  return notes.find((note) => note.id === noteId) ?? null;
}

/** Serialized. Returns the stored note with the same (author, clientNoteId) when one exists, else appends `note` and returns it. */
export function appendTeamNote(note: Omit<TeamNote, 'v'>): Promise<{ note: TeamNote; duplicate: boolean }> {
  const run = notesChain.then(async () => {
    const loaded = await loadNotes();
    const existing = loaded.notes.find((stored) => stored.author === note.author && stored.clientNoteId === note.clientNoteId);
    if (existing) return { note: existing, duplicate: true };
    const stored: TeamNote = {
      v: 1,
      id: note.id,
      clientNoteId: note.clientNoteId,
      projectKey: note.projectKey,
      issueId: note.issueId.toUpperCase(),
      author: note.author,
      authorLogin: note.authorLogin,
      body: note.body,
      mentions: [...note.mentions],
      createdAt: note.createdAt,
    };
    const path = loaded.path;
    await mkdir(getOverdeckHome(), { recursive: true });
    // After a torn final line, start a new line so the new note does not join the torn one.
    const prefix = loaded.endsWithNewline ? '' : '\n';
    try {
      await appendFile(path, `${prefix}${JSON.stringify(stored)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      notesCache = undefined;
      throw new Error(`Cannot write ${path}: ${(error as Error).message}`);
    }
    // Keep the cache in step without re-reading the whole file; a failed stat only forces the next read to reload.
    try {
      const info = await stat(path);
      notesCache = { path, size: info.size, mtimeMs: info.mtimeMs, endsWithNewline: true, notes: [...loaded.notes, stored] };
    } catch {
      notesCache = undefined;
    }
    return { note: stored, duplicate: false };
  });
  notesChain = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------------------------------------------
// Social state: team-social.json
// ---------------------------------------------------------------------------------------------------------------

function isTeamNotification(value: unknown): value is TeamNotification {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.noteId === 'string' &&
    typeof entry.projectKey === 'string' &&
    typeof entry.issueId === 'string' &&
    (entry.reason === 'mention' || entry.reason === 'follow') &&
    typeof entry.createdAt === 'string' &&
    (entry.readAt === null || typeof entry.readAt === 'string')
  );
}

function isPrincipalSocialState(value: unknown): value is PrincipalSocialState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.presenceOptIn === 'boolean' &&
    isStringRecord(state.follows) &&
    isStringRecord(state.pins) &&
    isStringRecord(state.snoozes) &&
    Array.isArray(state.notifications) &&
    state.notifications.every(isTeamNotification)
  );
}

function isTeamSocialFile(value: unknown): value is TeamSocialFile {
  if (typeof value !== 'object' || value === null) return false;
  const file = value as Record<string, unknown>;
  if (file.v !== 1 || typeof file.principals !== 'object' || file.principals === null || Array.isArray(file.principals)) return false;
  return Object.values(file.principals).every(isPrincipalSocialState);
}

/** The whole file; `{ v: 1, principals: {} }` when it does not exist. Throws an Error naming the path when it is corrupt. */
async function readSocial(): Promise<TeamSocialFile> {
  const path = teamSocialPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { v: 1, principals: {} };
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  if (!isTeamSocialFile(parsed)) throw new Error(`Cannot read ${path}: unexpected shape`);
  return parsed;
}

async function writeSocial(file: TeamSocialFile): Promise<void> {
  const home = getOverdeckHome();
  const temp = join(home, `${TEAM_SOCIAL_FILENAME}.${randomUUID()}.tmp`);
  await mkdir(home, { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, teamSocialPath());
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

let socialChain: Promise<unknown> = Promise.resolve();

/** `{ v: 1, principals: {} }` when the file is missing; throws an Error naming the path when it is corrupt. */
export async function readTeamSocial(): Promise<TeamSocialFile> {
  await socialChain;
  return readSocial();
}

/**
 * One serialized read-modify-write. `decide` returns `{ next }` to write it (temp file, rename, 0600) or
 * `{ next: null }` to write nothing. Rejects, writing nothing, on an I/O error or a corrupt file.
 */
export function updateTeamSocial<T>(decide: (current: TeamSocialFile) => { next: TeamSocialFile | null; result: T }): Promise<T> {
  const run = socialChain.then(async () => {
    const current = await readSocial();
    const { next, result } = decide(current);
    if (next === null) return result;
    await writeSocial({ v: 1, principals: next.principals });
    return result;
  });
  socialChain = run.catch(() => undefined);
  return run;
}

export function _resetTeamSocialForTests(): void {
  notesCache = undefined;
  notesChain = Promise.resolve();
  socialChain = Promise.resolve();
}
