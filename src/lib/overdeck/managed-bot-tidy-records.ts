/**
 * PAN-8193: what the managed bots propose to change in their memory, in `overdeck.db`. This is the only module that writes these tables.
 *
 * - `managed_bot_tidy_changes`: one change of one note, with the revision it was made for. A new text stands here only until somebody
 *   has decided. The texts before and after are read from the revisions of the note (`managed-bot-memory-records.ts`).
 * - `managed_bot_tidy_seen`: what each part of the memory looked like when a model was last asked about it. When it looks the same, no model is asked.
 *
 * `fingerprint` names the change by what it does, so one that was rejected or undone is not proposed again.
 */
import { createHash } from 'node:crypto';

import type { ManagedBotPrincipal, ManagedBotPrincipalKind, ManagedBotTidyChange } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export type ManagedBotTidyOrigin = { readonly kind: 'note'; readonly id: string; readonly revision: number } | { readonly kind: 'message'; readonly id: string };

export interface NewManagedBotTidyChange {
  readonly id: string;
  readonly botId: string;
  readonly action: ManagedBotTidyChange['action'];
  /** Facts of this project, or null for the private notes of `reader`. */
  readonly projectKey: string | null;
  readonly reader: Pick<ManagedBotPrincipal, 'kind' | 'id'> | null;
  /** The note as it was read; null for a new one, and revision 0 once that is saved. */
  readonly note: { readonly id: string; readonly revision: number } | null;
  /** The note that says the same and stays. */
  readonly keep: { readonly id: string; readonly revision: number } | null;
  /** The new text. */
  readonly text: string | null;
  readonly why: string;
  readonly origins: readonly ManagedBotTidyOrigin[];
  readonly isAutomatic: boolean;
  readonly fingerprint: string;
}

export interface ManagedBotTidyRecord extends Omit<NewManagedBotTidyChange, 'fingerprint'> {
  /** `outdated`: a note it was made for has changed since then. */
  readonly state: 'open' | 'accepted' | 'rejected' | 'undone' | 'outdated';
  readonly version: number;
  /** The revision of the note that this change made. */
  readonly savedRevision: number | null;
  readonly atMs: number;
}

interface ChangeRow {
  id: string; bot_id: string; action: ManagedBotTidyChange['action']; project_key: string | null; reader_kind: ManagedBotPrincipalKind | null; reader_id: string | null;
  note_id: string | null; note_revision: number | null; keep_id: string | null; keep_revision: number | null; text: string | null; why: string; origins: string; automatic: number;
  state: ManagedBotTidyRecord['state']; version: number; saved_revision: number | null; at: number; operation_id: string | null; operation_fingerprint: string | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_tidy_changes` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `action` text NOT NULL, `project_key` text, `reader_kind` text, `reader_id` text, `note_id` text, `note_revision` integer, `keep_id` text, `keep_revision` integer, `text` text, `why` text NOT NULL, `origins` text NOT NULL, `automatic` integer NOT NULL, `fingerprint` text NOT NULL, `state` text NOT NULL, `version` integer NOT NULL, `saved_revision` integer, `at` integer NOT NULL, `operation_id` text, `operation_fingerprint` text, UNIQUE (`bot_id`, `fingerprint`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_tidy_changes_bot` ON `managed_bot_tidy_changes` (`bot_id`, `state`, `at`)',
  "CREATE TABLE IF NOT EXISTS `managed_bot_tidy_seen` (`bot_id` text NOT NULL, `project_key` text NOT NULL, `notes` text NOT NULL, `messages_until` integer NOT NULL, PRIMARY KEY (`bot_id`, `project_key`))",
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const refOf = (id: string | null, revision: number | null) => (id === null || revision === null ? null : { id, revision });
const fromRow = (row: ChangeRow): ManagedBotTidyRecord => ({
  id: row.id, botId: row.bot_id, action: row.action, projectKey: row.project_key, reader: row.reader_kind === null || row.reader_id === null ? null : { kind: row.reader_kind, id: row.reader_id },
  note: refOf(row.note_id, row.note_revision), keep: refOf(row.keep_id, row.keep_revision), text: row.text, why: row.why, origins: JSON.parse(row.origins) as ManagedBotTidyOrigin[],
  isAutomatic: row.automatic === 1, state: row.state, version: row.version, savedRevision: row.saved_revision, atMs: row.at,
});

/** What a change does, whatever the revision is. Of two notes that say the same it does not matter which one goes. `before`: the text of the note, and of the one that stays. */
export const managedBotTidyFingerprint = (change: Pick<NewManagedBotTidyChange, 'action' | 'projectKey' | 'note' | 'keep' | 'text'>, before: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify([change.action, change.projectKey, [change.note?.id ?? '', change.keep?.id ?? ''].sort(), [...before].sort(), change.text])).digest('hex');

/** False when the same change was proposed before, whatever became of it. */
export const insertManagedBotTidyChange = (change: NewManagedBotTidyChange, nowMs: number): boolean => database().prepare(`
  INSERT INTO managed_bot_tidy_changes (id, bot_id, action, project_key, reader_kind, reader_id, note_id, note_revision, keep_id, keep_revision, text, why, origins, automatic, fingerprint, state, version, at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?) ON CONFLICT (bot_id, fingerprint) DO NOTHING
`).run(
  change.id, change.botId, change.action, change.projectKey, change.reader?.kind ?? null, change.reader?.id ?? null, change.note?.id ?? null, change.note?.revision ?? null,
  change.keep?.id ?? null, change.keep?.revision ?? null, change.text, change.why, JSON.stringify(change.origins), change.isAutomatic ? 1 : 0, change.fingerprint, nowMs,
).changes === 1;

export function getManagedBotTidyChange(id: string): ManagedBotTidyRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_tidy_changes WHERE id = ?').get<ChangeRow>(id);
  return row ? fromRow(row) : null;
}

/** The newest first. */
export const listManagedBotTidyChanges = (botId: string, states: readonly ManagedBotTidyRecord['state'][], limit: number): ManagedBotTidyRecord[] =>
  database().prepare(`SELECT * FROM managed_bot_tidy_changes WHERE bot_id = ? AND state IN (${states.map(() => '?').join(', ')}) ORDER BY at DESC, rowid DESC LIMIT ?`).all<ChangeRow>(botId, ...states, limit).map(fromRow);

/** Notes the operator kept or brought back. Nothing takes one of them away without asking. */
export const managedBotNotesToKeep = (botId: string): Set<string> => new Set(
  database().prepare("SELECT note_id FROM managed_bot_tidy_changes WHERE bot_id = ? AND action = 'delete' AND state IN ('rejected', 'undone')").all<{ note_id: string }>(botId).map((row) => row.note_id),
);

/** The same change can be proposed again after that. */
export function outdateManagedBotTidyChange(id: string): void {
  database().prepare("UPDATE managed_bot_tidy_changes SET state = 'outdated', text = NULL, fingerprint = id, version = version + 1 WHERE id = ? AND state = 'open'").run(id);
}

export type ManagedBotTidyOutcome =
  | { readonly kind: 'saved'; readonly change: ManagedBotTidyRecord; readonly replayed: boolean }
  | { readonly kind: 'stale'; readonly version: number }
  | { readonly kind: 'operation-reused' };

/** Whether this decision was made already, or cannot be made any more; null when it can. */
export function managedBotTidyReplay(id: string, version: number, from: 'open' | 'accepted', operation: ManagedBotOperation): ManagedBotTidyOutcome | null {
  const row = database().prepare('SELECT * FROM managed_bot_tidy_changes WHERE id = ?').get<ChangeRow>(id);
  if (!row) return { kind: 'stale', version: 0 };
  if (row.operation_id === operation.id) return row.operation_fingerprint === operation.fingerprint ? { kind: 'saved', change: fromRow(row), replayed: true } : { kind: 'operation-reused' };
  return row.version === version && row.state === from ? null : { kind: 'stale', version: row.version };
}

/** Writes a decision, after the memory was changed. The text is not needed any more: the note has it. */
export function decideManagedBotTidyChange(
  id: string, version: number, to: { readonly state: 'accepted' | 'rejected' | 'undone'; readonly noteId?: string; readonly savedRevision?: number }, operation: ManagedBotOperation,
): ManagedBotTidyOutcome {
  const db = database();
  return db.transaction((): ManagedBotTidyOutcome => {
    const earlier = managedBotTidyReplay(id, version, to.state === 'undone' ? 'accepted' : 'open', operation);
    if (earlier) return earlier;
    db.prepare(`
      UPDATE managed_bot_tidy_changes SET state = ?, text = NULL, note_revision = CASE WHEN note_id IS NULL AND ? IS NOT NULL THEN 0 ELSE note_revision END, note_id = COALESCE(note_id, ?), saved_revision = COALESCE(?, saved_revision), version = version + 1, operation_id = ?, operation_fingerprint = ? WHERE id = ?
    `).run(to.state, to.noteId ?? null, to.noteId ?? null, to.savedRevision ?? null, operation.id, operation.fingerprint, id);
    return { kind: 'saved', change: getManagedBotTidyChange(id)!, replayed: false };
  })();
}

// What a model was asked about already.

export interface ManagedBotTidySeen {
  /** Names every note with its revision. */
  readonly notes: string;
  readonly messagesUntilMs: number;
}

/** `projectKey` null: the private notes of the operator. */
export function getManagedBotTidySeen(botId: string, projectKey: string | null): ManagedBotTidySeen | null {
  const row = database().prepare('SELECT notes, messages_until FROM managed_bot_tidy_seen WHERE bot_id = ? AND project_key = ?').get<{ notes: string; messages_until: number }>(botId, projectKey ?? '');
  return row ? { notes: row.notes, messagesUntilMs: row.messages_until } : null;
}

export function setManagedBotTidySeen(botId: string, projectKey: string | null, seen: ManagedBotTidySeen): void {
  database().prepare('INSERT INTO managed_bot_tidy_seen (bot_id, project_key, notes, messages_until) VALUES (?, ?, ?, ?) ON CONFLICT (bot_id, project_key) DO UPDATE SET notes = excluded.notes, messages_until = excluded.messages_until')
    .run(botId, projectKey ?? '', seen.notes, seen.messagesUntilMs);
}
