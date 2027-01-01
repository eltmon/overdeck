/**
 * PAN-8199: what was taken over for a managed bot from another tool, in `overdeck.db`. This is the only module that reads or writes these tables.
 *
 * - `managed_bot_imports`: one row for each import that a person accepted, with its steps. A step is written before its change and again
 *   after it, so an import that stopped in the middle can be undone.
 * - `managed_bot_import_parts`: what each part of a source became at a bot, with the hash of the text as the source had it. The next import
 *   from the same place compares with it, so it finds what a person changed and never makes the same thing twice.
 * - `managed_bot_imported_skills`: the text of skills that were imported for one bot. `waiting` text is read by people only. An accepted
 *   text keeps the accepted one that it replaced (`previous`), and the step of an import keeps the waiting one, so an undo finds both.
 *
 * Instructions, notes and rules are not here: the services of the bot store them. Nothing here is a credential.
 */
import type { ManagedBotImportKind, ManagedBotImportSource, ManagedBotRuleTrigger } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotImportPartRecord {
  readonly key: string;
  readonly kind: ManagedBotImportKind;
  /** The note, the rule, or the name of the skill. */
  readonly ref: string;
  /** Of the text as the source had it. */
  readonly hash: string;
}

export interface ManagedBotSkillText {
  readonly description: string;
  readonly text: string;
  readonly hash: string;
  /** The accepted text that this one replaced when it was accepted. */
  readonly previous: ManagedBotSkillText | null;
}

/** What a bot had of a skill right before an import. */
export interface ManagedBotSkillBefore {
  readonly waiting: ManagedBotSkillText | null;
  /** The hash of the accepted text. */
  readonly accepted: string | null;
}

export interface ManagedBotImportStep {
  readonly key: string;
  readonly kind: ManagedBotImportKind;
  readonly title: string;
  /** Null until the change is there. */
  readonly ref: string | null;
  readonly hash: string;
  /** The revision, the rule or the skill that a person gets back; null for a part that was added. */
  readonly before: { readonly revision: number } | { readonly skill: ManagedBotSkillBefore } | { readonly rule: { readonly name: string; readonly task: string; readonly trigger: ManagedBotRuleTrigger } } | null;
  /** What was known about the part before. */
  readonly known: ManagedBotImportPartRecord | null;
}

export interface ManagedBotImportRecord {
  readonly id: string;
  readonly hostId: string;
  /** Null until a new bot is there. */
  readonly botId: string | null;
  readonly isNew: boolean;
  readonly source: ManagedBotImportSource;
  /** Where it was read, for people. */
  readonly label: string;
  /** Names the place and the bot in it. */
  readonly origin: string;
  readonly fingerprint: string;
  readonly state: 'applying' | 'done' | 'undone';
  readonly steps: readonly ManagedBotImportStep[];
  readonly createdAtMs: number;
}

interface ImportRow {
  id: string; host_id: string; bot_id: string | null; is_new: number; source: string; label: string; origin: string; fingerprint: string; state: string; steps: string;
  operation_id: string; request: string; created_at: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_imports` (`id` text PRIMARY KEY NOT NULL, `host_id` text NOT NULL, `bot_id` text, `is_new` integer NOT NULL, `source` text NOT NULL, `label` text NOT NULL, `origin` text NOT NULL, `fingerprint` text NOT NULL, `state` text NOT NULL, `steps` text NOT NULL, `operation_id` text NOT NULL, `request` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`host_id`, `operation_id`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_import_parts` (`bot_id` text NOT NULL, `origin` text NOT NULL, `key` text NOT NULL, `kind` text NOT NULL, `ref` text NOT NULL, `hash` text NOT NULL, PRIMARY KEY (`bot_id`, `origin`, `key`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_imported_skills` (`bot_id` text NOT NULL, `name` text NOT NULL, `state` text NOT NULL, `description` text NOT NULL, `text` text NOT NULL, `hash` text NOT NULL, `previous` text, `at` integer NOT NULL, PRIMARY KEY (`bot_id`, `name`, `state`))',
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

const fromRow = (row: ImportRow): ManagedBotImportRecord => ({
  id: row.id, hostId: row.host_id, botId: row.bot_id, isNew: row.is_new === 1, source: row.source as ManagedBotImportSource, label: row.label, origin: row.origin, fingerprint: row.fingerprint,
  state: row.state as ManagedBotImportRecord['state'], steps: JSON.parse(row.steps) as ManagedBotImportStep[], createdAtMs: row.created_at,
});

/** Starts an import, or gives back the one of an earlier try; `reused` when the id belongs to another request. */
export function beginManagedBotImport(record: Omit<ManagedBotImportRecord, 'state' | 'steps' | 'createdAtMs'>, operation: ManagedBotOperation, nowMs: number): { readonly record: ManagedBotImportRecord; readonly isFirst: boolean } | 'reused' {
  const db = database();
  return db.transaction(() => {
    const earlier = db.prepare('SELECT * FROM managed_bot_imports WHERE host_id = ? AND operation_id = ?').get<ImportRow>(record.hostId, operation.id);
    if (earlier) return earlier.request === operation.fingerprint ? { record: fromRow(earlier), isFirst: false } : 'reused' as const;
    db.prepare("INSERT INTO managed_bot_imports (id, host_id, bot_id, is_new, source, label, origin, fingerprint, state, steps, operation_id, request, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'applying', '[]', ?, ?, ?)")
      .run(record.id, record.hostId, record.botId, record.isNew ? 1 : 0, record.source, record.label, record.origin, record.fingerprint, operation.id, operation.fingerprint, nowMs);
    return { record: getManagedBotImport(record.id)!, isFirst: true };
  })();
}

/** What an earlier try of the same request made; `reused` when the id belongs to another request. */
export function managedBotImportReplay(hostId: string, operation: ManagedBotOperation): ManagedBotImportRecord | 'reused' | null {
  const row = database().prepare('SELECT * FROM managed_bot_imports WHERE host_id = ? AND operation_id = ?').get<ImportRow>(hostId, operation.id);
  return !row ? null : row.request === operation.fingerprint ? fromRow(row) : 'reused';
}

export function getManagedBotImport(id: string): ManagedBotImportRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_imports WHERE id = ?').get<ImportRow>(id);
  return row ? fromRow(row) : null;
}

export function saveManagedBotImportProgress(id: string, botId: string | null, steps: readonly ManagedBotImportStep[]): void {
  database().prepare('UPDATE managed_bot_imports SET bot_id = ?, steps = ? WHERE id = ?').run(botId, JSON.stringify(steps), id);
}

/** Ends an import, together with what the next one compares with. */
export function finishManagedBotImport({ id, origin }: Pick<ManagedBotImportRecord, 'id' | 'origin'>, botId: string, parts: readonly ManagedBotImportPartRecord[]): void {
  const db = database();
  db.transaction(() => {
    for (const part of parts) putPart(db, botId, origin, part);
    db.prepare("UPDATE managed_bot_imports SET state = 'done' WHERE id = ?").run(id);
  })();
}

function putPart(db: SqliteDatabase, botId: string, origin: string, { key, kind, ref, hash }: ManagedBotImportPartRecord): void {
  db.prepare('INSERT INTO managed_bot_import_parts (bot_id, origin, key, kind, ref, hash) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (bot_id, origin, key) DO UPDATE SET kind = excluded.kind, ref = excluded.ref, hash = excluded.hash')
    .run(botId, origin, key, kind, ref, hash);
}

/** Marks an import as undone, and takes back what it said about its parts. */
export function undoneManagedBotImport({ id, origin, botId, steps }: ManagedBotImportRecord): void {
  const db = database();
  db.transaction(() => {
    for (const { key, known } of botId === null ? [] : steps) {
      if (known) putPart(db, botId!, origin, known);
      else db.prepare('DELETE FROM managed_bot_import_parts WHERE bot_id = ? AND origin = ? AND key = ?').run(botId, origin, key);
    }
    db.prepare("UPDATE managed_bot_imports SET state = 'undone' WHERE id = ?").run(id);
  })();
}

/** Newest first. */
export const listManagedBotImports = (botId: string): ManagedBotImportRecord[] =>
  database().prepare('SELECT * FROM managed_bot_imports WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC').all<ImportRow>(botId).map(fromRow);

/** The bots that got something from this place, the last one first. */
export const managedBotsOfImport = (origin: string): string[] =>
  database().prepare("SELECT bot_id FROM managed_bot_imports WHERE origin = ? AND state = 'done' ORDER BY created_at DESC, rowid DESC").all<{ bot_id: string }>(origin).map(({ bot_id }) => bot_id);

export const listManagedBotImportParts = (botId: string, origin: string): ManagedBotImportPartRecord[] =>
  database().prepare('SELECT key, kind, ref, hash FROM managed_bot_import_parts WHERE bot_id = ? AND origin = ?').all<{ key: string; kind: ManagedBotImportKind; ref: string; hash: string }>(botId, origin);

export interface ManagedBotImportedSkillRecord extends ManagedBotSkillText {
  readonly name: string;
  readonly state: 'waiting' | 'accepted';
}

type SkillRow = Omit<ManagedBotImportedSkillRecord, 'previous'> & { readonly previous: string | null };

export const listManagedBotImportedSkills = (botId: string): ManagedBotImportedSkillRecord[] =>
  database().prepare('SELECT name, state, description, text, hash, previous FROM managed_bot_imported_skills WHERE bot_id = ? ORDER BY name, state').all<SkillRow>(botId)
    .map((row) => ({ ...row, previous: row.previous === null ? null : JSON.parse(row.previous) as ManagedBotSkillText }));

/** The text that the bot may read. */
export const managedBotImportedSkill = (botId: string, name: string): ManagedBotImportedSkillRecord | null => skillIn(botId, name, 'accepted');

const skillIn = (botId: string, name: string, state: ManagedBotImportedSkillRecord['state']): ManagedBotImportedSkillRecord | null =>
  listManagedBotImportedSkills(botId).find((skill) => skill.name === name && skill.state === state) ?? null;

const textOf = ({ description, text, hash, previous }: ManagedBotSkillText): ManagedBotSkillText => ({ description, text, hash, previous });

/** Puts a text in its place, or empties the place. */
function putSkill(db: SqliteDatabase, botId: string, name: string, state: ManagedBotImportedSkillRecord['state'], skill: ManagedBotSkillText | null, nowMs: number): void {
  db.prepare('DELETE FROM managed_bot_imported_skills WHERE bot_id = ? AND name = ? AND state = ?').run(botId, name, state);
  if (!skill) return;
  db.prepare('INSERT INTO managed_bot_imported_skills (bot_id, name, state, description, text, hash, previous, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(botId, name, state, skill.description, skill.text, skill.hash, skill.previous && JSON.stringify(skill.previous), nowMs);
}

/** For the step of an import, right before `holdManagedBotImportedSkill`. */
export function managedBotSkillBefore(botId: string, name: string): ManagedBotSkillBefore {
  const waiting = skillIn(botId, name, 'waiting');
  return { waiting: waiting && textOf(waiting), accepted: skillIn(botId, name, 'accepted')?.hash ?? null };
}

/** Another text of a skill that the bot has already waits beside it. The text that was accepted before does not wait again. */
export function holdManagedBotImportedSkill(botId: string, { name, ...skill }: Pick<ManagedBotImportedSkillRecord, 'name' | 'description' | 'text' | 'hash'>, nowMs: number): void {
  const db = database();
  db.transaction(() => putSkill(db, botId, name, 'waiting', skillIn(botId, name, 'accepted')?.hash === skill.hash ? null : { ...skill, previous: null }, nowMs))();
}

/** Only the text with this hash, so that nobody accepts another one than they read. False when it is not there. */
export function acceptManagedBotImportedSkill(botId: string, name: string, hash: string, nowMs: number): boolean {
  const db = database();
  return db.transaction(() => {
    const waiting = skillIn(botId, name, 'waiting');
    if (waiting?.hash !== hash) return false;
    const replaced = skillIn(botId, name, 'accepted');
    putSkill(db, botId, name, 'accepted', { ...textOf(waiting), previous: replaced && textOf(replaced) }, nowMs);
    putSkill(db, botId, name, 'waiting', null, nowMs);
    return true;
  })();
}

/**
 * Gives a bot back what it had of a skill before an import wrote the text with this hash. When that text is not there any more, a person
 * took it away, and what is there stays.
 */
export function takeBackManagedBotImportedSkill(botId: string, name: string, hash: string, before: ManagedBotSkillBefore, nowMs: number): void {
  const db = database();
  db.transaction(() => {
    const accepted = skillIn(botId, name, 'accepted');
    const wasAccepted = before.accepted === hash;
    if (accepted?.hash === hash) {
      if (!wasAccepted) putSkill(db, botId, name, 'accepted', accepted.previous, nowMs);
    } else if (wasAccepted || skillIn(botId, name, 'waiting')?.hash !== hash) return;
    putSkill(db, botId, name, 'waiting', before.waiting, nowMs);
  })();
}

/** False when no text with this hash is there. */
export const removeManagedBotImportedSkill = (botId: string, name: string, hash: string): boolean =>
  database().prepare('DELETE FROM managed_bot_imported_skills WHERE bot_id = ? AND name = ? AND hash = ?').run(botId, name, hash).changes > 0;
