/**
 * PAN-8189: the instructions and notes of the managed bots (docs/managed-bots/memory.md).
 *
 * The text of each revision is one Markdown file that is never written again:
 * `<OVERDECK_HOME>/managed-bot-memory/<bot>/<note>/<file>.md`. The folder is not the working folder of the bot, and it is on
 * the read-deny list of every isolated agent. `overdeck.db` says which file counts (`managed_bot_memory`) and keeps the
 * history (`managed_bot_memory_revisions`): who changed what, when and from which revision, without the text. Two triggers
 * make the database refuse a change or a deletion of that history. This is the only module that writes the two tables (a
 * project key rename also updates `managed_bot_memory`, see `project-key-rename.ts`).
 *
 * A change is one immediate transaction: it answers a repeated operation id with the saved note, compares the revision the
 * caller edited from, and adds a revision. The file is on the disk before that, so nothing is acknowledged that is not
 * stored; when the change is refused, its file goes away again. A file whose hash is not the stored one is not used.
 *
 * Who may read or write a note is decided elsewhere: `services/managed-bots/memory-storage.ts` for people, and
 * `managed-bot-context.ts` for the sessions of a bot.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isManagedBotId, MANAGED_BOT_MAX_NOTES, type ManagedBotNoteAction, type ManagedBotNoteKind, type ManagedBotPrincipal, type ManagedBotPrincipalKind } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckHome } from '../paths.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotMemoryRecord {
  readonly id: string;
  readonly botId: string;
  readonly kind: ManagedBotNoteKind;
  /** Only of a `project` note. */
  readonly projectKey: string | null;
  /** Whose note it is. Only of a `private` note. */
  readonly reader: Pick<ManagedBotPrincipal, 'kind' | 'id'> | null;
  readonly revision: number;
  /** Null when the note is deleted. */
  readonly file: ManagedBotMemoryFile | null;
  /** Who made the current revision. */
  readonly author: string;
  readonly updatedAtMs: number;
}

export interface ManagedBotMemoryFile {
  readonly name: string;
  readonly sha256: string;
}

export interface ManagedBotMemoryRevision {
  readonly revision: number;
  readonly action: ManagedBotNoteAction;
  readonly author: ManagedBotPrincipal;
  readonly source: string;
  readonly fromRevision: number | null;
  readonly file: ManagedBotMemoryFile | null;
  readonly atMs: number;
}

export type ManagedBotMemoryOutcome =
  | { readonly kind: 'saved'; readonly note: ManagedBotMemoryRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'unknown-revision' | 'too-many' | 'refused' }
  | { readonly kind: 'stale'; readonly revision: number };

/** Who makes a change, and whether they still may: asked again inside the transaction. */
export interface ManagedBotMemoryAuthor {
  readonly principal: ManagedBotPrincipal;
  readonly source: string;
  readonly mayWrite: () => boolean;
}

export type ManagedBotMemoryChange =
  | { readonly action: 'edit'; readonly text: string }
  | { readonly action: 'undo'; readonly to: number }
  | { readonly action: 'delete' };

interface NoteRow {
  id: string;
  bot_id: string;
  kind: ManagedBotNoteKind;
  project_key: string | null;
  reader_kind: ManagedBotPrincipalKind | null;
  reader_id: string | null;
  revision: number;
  file: string | null;
  sha256: string | null;
  author_label: string;
  at: number;
}

interface RevisionRow {
  note_id: string;
  revision: number;
  action: ManagedBotNoteAction;
  file: string | null;
  sha256: string | null;
  author_kind: ManagedBotPrincipalKind;
  author_id: string;
  author_label: string;
  source: string;
  from_revision: number | null;
  fingerprint: string;
  at: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_memory` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `kind` text NOT NULL, `project_key` text, `host_local` integer NOT NULL, `reader_kind` text, `reader_id` text, `revision` integer NOT NULL, `created_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_memory_bot` ON `managed_bot_memory` (`bot_id`, `kind`)',
  "CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_memory_instructions` ON `managed_bot_memory` (`bot_id`) WHERE `kind` = 'instructions'",
  'CREATE TABLE IF NOT EXISTS `managed_bot_memory_revisions` (`note_id` text NOT NULL, `revision` integer NOT NULL, `action` text NOT NULL, `file` text, `sha256` text, `author_kind` text NOT NULL, `author_id` text NOT NULL, `author_label` text NOT NULL, `source` text NOT NULL, `from_revision` integer, `host_id` text NOT NULL, `bot_id` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `at` integer NOT NULL, PRIMARY KEY (`note_id`, `revision`), UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_memory_revisions_no_update` BEFORE UPDATE ON `managed_bot_memory_revisions` BEGIN SELECT RAISE(ABORT, 'managed_bot_memory_revisions is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_memory_revisions_no_delete` BEFORE DELETE ON `managed_bot_memory_revisions` BEGIN SELECT RAISE(ABORT, 'managed_bot_memory_revisions is append-only'); END",
].join(';\n');

/** A note with its current revision. */
const SELECT_NOTE = `
  SELECT n.id, n.bot_id, n.kind, n.project_key, n.reader_kind, n.reader_id, n.revision, r.file, r.sha256, r.author_label, r.at
  FROM managed_bot_memory n JOIN managed_bot_memory_revisions r ON r.note_id = n.id AND r.revision = n.revision`;

const NOTE_ID = /^mbn_[0-9a-f]{32}$/;
const FILE_NAME = /^[0-9a-f]{32}\.md$/;

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const fileOf = ({ file, sha256 }: Pick<RevisionRow, 'file' | 'sha256'>): ManagedBotMemoryFile | null => (file === null || sha256 === null ? null : { name: file, sha256 });

const noteFromRow = (row: NoteRow): ManagedBotMemoryRecord => ({
  id: row.id, botId: row.bot_id, kind: row.kind, projectKey: row.project_key,
  reader: row.reader_kind === null || row.reader_id === null ? null : { kind: row.reader_kind, id: row.reader_id },
  revision: row.revision, file: fileOf(row), author: row.author_label, updatedAtMs: row.at,
});

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The folder of a bot in the store, or of one note in it. Ids are checked before they become part of a path, and a link that
 * leads out of the store is refused.
 */
export async function managedBotMemoryDir(botId: string, folder: string): Promise<string> {
  if (!isManagedBotId(botId) || !(NOTE_ID.test(folder) || folder === 'launch')) throw new Error('this is not a folder of a managed bot');
  const home = await realpath(getOverdeckHome());
  const dir = join(home, 'managed-bot-memory', botId, folder);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== dir) throw new Error('the memory folder of a managed bot leads out of the Overdeck home');
  return dir;
}

/** The text of a revision; null when its file is missing or is not what was stored. */
export async function readManagedBotMemoryFile(note: Pick<ManagedBotMemoryRecord, 'id' | 'botId'>, file: ManagedBotMemoryFile): Promise<string | null> {
  if (!FILE_NAME.test(file.name)) return null;
  try {
    const handle = await open(join(await managedBotMemoryDir(note.botId, note.id), file.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const text = await handle.readFile('utf8');
      return sha256(text) === file.sha256 ? text : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Runs `write` with the text on the disk, and takes the file away again unless `write` has used it. */
async function withFile(note: Pick<ManagedBotMemoryRecord, 'id' | 'botId'>, text: string, write: (file: ManagedBotMemoryFile) => ManagedBotMemoryOutcome): Promise<ManagedBotMemoryOutcome> {
  const file: ManagedBotMemoryFile = { name: `${randomBytes(16).toString('hex')}.md`, sha256: sha256(text) };
  const path = join(await managedBotMemoryDir(note.botId, note.id), file.name);
  let used = false;
  try {
    await writeFile(path, text, { mode: 0o600, flag: 'wx', flush: true });
    const outcome = write(file);
    used = outcome.kind === 'saved' && !outcome.replayed;
    return outcome;
  } finally {
    if (!used) await rm(path, { force: true });
  }
}

function replayOf(db: SqliteDatabase, hostId: string, botId: string, operation: ManagedBotOperation): ManagedBotMemoryOutcome | null {
  const earlier = db.prepare('SELECT note_id, fingerprint FROM managed_bot_memory_revisions WHERE host_id = ? AND bot_id = ? AND operation_id = ?')
    .get<Pick<RevisionRow, 'note_id' | 'fingerprint'>>(hostId, botId, operation.id);
  if (!earlier) return null;
  return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', note: getManagedBotMemory(earlier.note_id)!, replayed: true } : { kind: 'operation-reused' };
}

function addRevision(
  db: SqliteDatabase, note: { id: string; botId: string; hostId: string }, revision: number,
  change: { action: ManagedBotNoteAction; file: ManagedBotMemoryFile | null; fromRevision?: number },
  by: ManagedBotMemoryAuthor, operation: ManagedBotOperation, nowMs: number,
): void {
  db.prepare(`
    INSERT INTO managed_bot_memory_revisions (note_id, revision, action, file, sha256, author_kind, author_id, author_label, source, from_revision, host_id, bot_id, operation_id, fingerprint, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    note.id, revision, change.action, change.file?.name ?? null, change.file?.sha256 ?? null, by.principal.kind, by.principal.id, by.principal.label, by.source,
    change.fromRevision ?? null, note.hostId, note.botId, operation.id, operation.fingerprint, nowMs,
  );
}

/** Whether this person, or this project, has all the notes it can have at the bot. */
const isFull = ({ botId, kind, projectKey, reader }: Pick<ManagedBotMemoryRecord, 'botId' | 'kind' | 'projectKey' | 'reader'>): boolean => listManagedBotMemory(botId)
  .filter((other) => other.file !== null && other.kind === kind && other.projectKey === projectKey && other.reader?.kind === reader?.kind && other.reader?.id === reader?.id).length >= MANAGED_BOT_MAX_NOTES;

/** Adds a note. A bot has one text of instructions: adding goes on with a deleted one, and is a stale change of one that is there. */
export async function insertManagedBotMemory(
  note: Pick<ManagedBotMemoryRecord, 'botId' | 'kind' | 'projectKey' | 'reader'> & { readonly hostId: string; readonly hostIsLocal: boolean; readonly text: string },
  by: ManagedBotMemoryAuthor, operation: ManagedBotOperation, nowMs: number,
): Promise<ManagedBotMemoryOutcome> {
  const instructions = () => (note.kind === 'instructions' ? listManagedBotMemory(note.botId).find(({ kind }) => kind === 'instructions') : undefined);
  const before = instructions();
  const isNew = before?.file !== null;
  const created = { id: before?.file === null ? before.id : `mbn_${randomBytes(16).toString('hex')}`, botId: note.botId, hostId: note.hostId };
  const outcome = await withFile(created, note.text, (file) => {
    const db = database();
    return db.transaction((): ManagedBotMemoryOutcome => {
      const replay = replayOf(db, note.hostId, note.botId, operation);
      if (replay) return replay;
      if (!by.mayWrite()) return { kind: 'refused' };
      const current = instructions();
      if (current && (current.id !== created.id || current.file !== null)) return { kind: 'stale', revision: current.revision };
      if (current) {
        db.prepare('UPDATE managed_bot_memory SET revision = revision + 1 WHERE id = ?').run(current.id);
        addRevision(db, created, current.revision + 1, { action: 'create', file }, by, operation, nowMs);
        return { kind: 'saved', note: getManagedBotMemory(created.id)!, replayed: false };
      }
      if (isFull(note)) return { kind: 'too-many' };
      db.prepare('INSERT INTO managed_bot_memory (id, bot_id, kind, project_key, host_local, reader_kind, reader_id, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
        .run(created.id, note.botId, note.kind, note.projectKey, note.hostIsLocal ? 1 : 0, note.reader?.kind ?? null, note.reader?.id ?? null, nowMs);
      addRevision(db, created, 1, { action: 'create', file }, by, operation, nowMs);
      return { kind: 'saved', note: getManagedBotMemory(created.id)!, replayed: false };
    })();
  });
  if (isNew && (outcome.kind !== 'saved' || outcome.replayed)) await rm(await managedBotMemoryDir(note.botId, created.id), { recursive: true, force: true });
  return outcome;
}

/** Adds a revision to the note, when `revision` still is the current one. Nothing of the history is taken away. */
export async function changeManagedBotMemory(
  note: Pick<ManagedBotMemoryRecord, 'id' | 'botId'> & { readonly hostId: string }, revision: number, change: ManagedBotMemoryChange,
  by: ManagedBotMemoryAuthor, operation: ManagedBotOperation, nowMs: number,
): Promise<ManagedBotMemoryOutcome> {
  const write = (next: (current: ManagedBotMemoryRecord) => { file: ManagedBotMemoryFile | null; fromRevision?: number } | ManagedBotMemoryOutcome): ManagedBotMemoryOutcome => {
    const db = database();
    return db.transaction((): ManagedBotMemoryOutcome => {
      const replay = replayOf(db, note.hostId, note.botId, operation);
      if (replay) return replay;
      const current = getManagedBotMemory(note.id);
      if (current?.botId !== note.botId) return { kind: 'unknown' };
      if (!by.mayWrite()) return { kind: 'refused' };
      if (current.revision !== revision) return { kind: 'stale', revision: current.revision };
      const made = next(current);
      if ('kind' in made) return made;
      db.prepare('UPDATE managed_bot_memory SET revision = revision + 1 WHERE id = ?').run(note.id);
      addRevision(db, note, revision + 1, { action: change.action, ...made }, by, operation, nowMs);
      return { kind: 'saved', note: getManagedBotMemory(note.id)!, replayed: false };
    })();
  };
  switch (change.action) {
    // A deleted note comes back by an undo, so that nobody edits a text that is gone.
    case 'edit': return withFile(note, change.text, (file) => write((current) => (current.file === null ? { kind: 'unknown' } : { file })));
    case 'delete': return write((current) => (current.file === null ? { kind: 'unknown' } : { file: null }));
    case 'undo': {
      const earlier = listManagedBotMemoryRevisions(note.id).find((entry) => entry.revision === change.to)?.file ?? null;
      if (earlier === null || await readManagedBotMemoryFile(note, earlier) === null) return { kind: 'unknown-revision' };
      return write((current) => (current.file === null && isFull(current) ? { kind: 'too-many' } : { file: earlier, fromRevision: change.to }));
    }
  }
}

export function getManagedBotMemory(id: string): ManagedBotMemoryRecord | null {
  const row = database().prepare(`${SELECT_NOTE} WHERE n.id = ?`).get<NoteRow>(id);
  return row ? noteFromRow(row) : null;
}

/** Every note of the bot, deleted ones too, the last changed first. */
export function listManagedBotMemory(botId: string): ManagedBotMemoryRecord[] {
  return database().prepare(`${SELECT_NOTE} WHERE n.bot_id = ? ORDER BY r.at DESC, n.id`).all<NoteRow>(botId).map(noteFromRow);
}

/** What the bots share about a project of this computer. */
export function listManagedBotMemoryOfProject(projectKey: string): ManagedBotMemoryRecord[] {
  return database().prepare(`${SELECT_NOTE} WHERE n.kind = 'project' AND n.project_key = ? AND n.host_local = 1 AND r.file IS NOT NULL ORDER BY r.at DESC, n.id`).all<NoteRow>(projectKey).map(noteFromRow);
}

/** The history of a note, newest first. */
export function listManagedBotMemoryRevisions(noteId: string): ManagedBotMemoryRevision[] {
  return database().prepare('SELECT * FROM managed_bot_memory_revisions WHERE note_id = ? ORDER BY revision DESC').all<RevisionRow>(noteId).map((row) => ({
    revision: row.revision, action: row.action, author: { kind: row.author_kind, id: row.author_id, label: row.author_label },
    source: row.source, fromRevision: row.from_revision, file: fileOf(row), atMs: row.at,
  }));
}
