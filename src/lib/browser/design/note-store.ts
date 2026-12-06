/**
 * Design Mode notes in `overdeck.db` (PAN-6040, PRD D-7 and §5.4). Unsent notes are user data
 * (epic D7): they survive dashboard reloads and server restarts and are deleted when their tab
 * closes. Each row holds one `BrowserNote` as JSON; its screenshot PNG and pasted images live
 * under `~/.overdeck/browser/notes/<tabId>/`. P5 reads unsent notes through `listNotes`.
 *
 * Like `tab-store.ts`, this module creates its table itself, once per database handle, with the
 * idempotent `runSchemaTopUp`. Rows decode one at a time, so a damaged row is skipped with one
 * warning and never hides the others.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BrowserNote, type BrowserNoteImage } from '@overdeck/contracts';
import { Option, Schema } from 'effect';

import { getOverdeckDatabase, runSchemaTopUp } from '../../overdeck/infra.js';
import { getOverdeckHome } from '../../paths.js';

const CREATE_BROWSER_NOTES =
  'CREATE TABLE IF NOT EXISTS `browser_notes` (`note_id` text PRIMARY KEY NOT NULL, `tab_id` text NOT NULL, `page_url` text NOT NULL, `created_at` integer NOT NULL, `note_json` text NOT NULL)';
const CREATE_BROWSER_NOTES_TAB_INDEX =
  'CREATE INDEX IF NOT EXISTS `browser_notes_tab` ON `browser_notes` (`tab_id`, `created_at`)';

/** File extension of each image type a note accepts. */
export const NOTE_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const NAME_MAX_LENGTH = 200;

interface BrowserNoteRow {
  readonly note_id: string;
  readonly note_json: string;
}

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE_BROWSER_NOTES);
    runSchemaTopUp(db, CREATE_BROWSER_NOTES_TAB_INDEX);
    ensured = db;
  }
  return db;
}

const decodeNote = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserNote));
const encodeNote = Schema.encodeSync(Schema.fromJsonString(BrowserNote));

/** `~/.overdeck/browser/notes/<tabId>`. Refuses a tab id that is not a plain path segment. */
export function noteDir(tabId: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(tabId)) {
    throw new Error(`[browser] not a valid tab id for a notes directory: ${JSON.stringify(tabId)}`);
  }
  return join(getOverdeckHome(), 'browser', 'notes', tabId);
}

/** Where a note's screenshot PNG lives. */
export function noteScreenshotPath(tabId: string, noteId: string): string {
  return join(noteDir(tabId), `${noteId}.png`);
}

/** The tab's notes, oldest first. Damaged rows are skipped with one warning in all. */
export async function listNotes(
  tabId: string,
  warn: (message: string) => void = console.warn,
): Promise<BrowserNote[]> {
  const rows = database()
    .prepare('SELECT note_id, note_json FROM browser_notes WHERE tab_id = ? ORDER BY created_at, rowid')
    .all(tabId) as BrowserNoteRow[];
  const notes: BrowserNote[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    const note = decodeNote(row.note_json);
    if (Option.isSome(note)) notes.push(note.value);
    else skipped.push(row.note_id);
  }
  if (skipped.length > 0) warn(`[browser] skipped damaged notes of tab ${tabId}: ${skipped.join(', ')}`);
  return notes;
}

/** How many notes the tab has on one page (`page.sanitizedUrl`). */
export async function countNotesOnPage(tabId: string, pageUrl: string): Promise<number> {
  const row = database()
    .prepare('SELECT COUNT(*) AS count FROM browser_notes WHERE tab_id = ? AND page_url = ?')
    .get(tabId, pageUrl) as { count: number };
  return row.count;
}

export async function insertNote(note: BrowserNote): Promise<void> {
  const createdAt = Date.parse(note.createdAt);
  database()
    .prepare(
      'INSERT INTO browser_notes (note_id, tab_id, page_url, created_at, note_json) VALUES (?, ?, ?, ?, ?)',
    )
    .run(note.id, note.tabId, note.page.sanitizedUrl, Number.isNaN(createdAt) ? Date.now() : createdAt, encodeNote(note));
}

/** Deletes one note and its screenshot. Answers whether the note existed. */
export async function deleteNote(tabId: string, noteId: string): Promise<boolean> {
  const result = database()
    .prepare('DELETE FROM browser_notes WHERE tab_id = ? AND note_id = ?')
    .run(tabId, noteId);
  if (Number(result.changes) === 0) return false;
  await rm(noteScreenshotPath(tabId, noteId), { force: true });
  return true;
}

/** Deletes every note of the tab and the tab's notes directory (screenshots and images). */
export async function deleteTabNotes(tabId: string): Promise<void> {
  database().prepare('DELETE FROM browser_notes WHERE tab_id = ?').run(tabId);
  await rm(noteDir(tabId), { recursive: true, force: true });
}

/** Writes a pasted image under `notes/<tabId>/images/` and answers its record. */
export async function saveNoteImage(
  tabId: string,
  bytes: Uint8Array,
  name: string,
  mimeType: string,
): Promise<BrowserNoteImage> {
  const extension = NOTE_IMAGE_EXTENSIONS[mimeType];
  if (!extension) throw new Error(`[browser] unsupported note image type: ${mimeType}`);
  const id = randomUUID();
  const dir = join(noteDir(tabId), 'images');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}${extension}`);
  await writeFile(path, bytes);
  return { id, path, name: name.slice(0, NAME_MAX_LENGTH), mimeType };
}
