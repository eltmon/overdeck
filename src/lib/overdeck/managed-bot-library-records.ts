/**
 * PAN-8199: which managed bots were made from a job of the library, in `overdeck.db` (`managed_bot_library`). This is the only module that
 * reads or writes the table.
 *
 * A row keeps the version of the job, what the person answered, and a hash of each text as the library wrote it. An update compares
 * these hashes with the texts of now: what has another hash was changed by a person, and it stays. `operation_id` and `fingerprint` are of
 * the request that made the bot, so a second try finds the same bot.
 */
import { createHash } from 'node:crypto';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotLibraryRecord {
  readonly botId: string;
  readonly hostId: string;
  readonly job: string;
  readonly version: number;
  readonly answers: Readonly<Record<string, string>>;
  readonly purposeHash: string;
  readonly instructionsHash: string;
  /** Null when no draft could be saved. */
  readonly ruleId: string | null;
  readonly ruleHash: string;
  /** What could not be made. */
  readonly problems: readonly string[];
}

interface Row {
  bot_id: string; host_id: string; job: string; version: number; answers: string; purpose_hash: string; instructions_hash: string; rule_id: string | null; rule_hash: string; problems: string;
  operation_id: string; fingerprint: string;
}

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `managed_bot_library` (`bot_id` text PRIMARY KEY NOT NULL, `host_id` text NOT NULL, `job` text NOT NULL, `version` integer NOT NULL, `answers` text NOT NULL, `purpose_hash` text NOT NULL, `instructions_hash` text NOT NULL, `rule_id` text, `rule_hash` text NOT NULL, `problems` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, UNIQUE (`host_id`, `operation_id`))';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

/** Of a text as Overdeck stores it. */
export const managedBotTextHash = (...texts: readonly string[]): string => createHash('sha256').update(JSON.stringify(texts)).digest('hex');

const fromRow = (row: Row): ManagedBotLibraryRecord => ({
  botId: row.bot_id, hostId: row.host_id, job: row.job, version: row.version, answers: JSON.parse(row.answers) as Record<string, string>,
  purposeHash: row.purpose_hash, instructionsHash: row.instructions_hash, ruleId: row.rule_id, ruleHash: row.rule_hash, problems: JSON.parse(row.problems) as string[],
});

/** What an earlier try of the same request made; `reused` when the id belongs to another request. */
export function managedBotLibraryReplay(hostId: string, operation: ManagedBotOperation): ManagedBotLibraryRecord | 'reused' | null {
  const row = database().prepare('SELECT * FROM managed_bot_library WHERE host_id = ? AND operation_id = ?').get<Row>(hostId, operation.id);
  return !row ? null : row.fingerprint === operation.fingerprint ? fromRow(row) : 'reused';
}

/** Keeps the first of two tries of the same request. */
export function insertManagedBotLibraryRecord(record: ManagedBotLibraryRecord, operation: ManagedBotOperation, nowMs: number): void {
  database().prepare(`
    INSERT INTO managed_bot_library (bot_id, host_id, job, version, answers, purpose_hash, instructions_hash, rule_id, rule_hash, problems, operation_id, fingerprint, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(record.botId, record.hostId, record.job, record.version, JSON.stringify(record.answers), record.purposeHash, record.instructionsHash, record.ruleId, record.ruleHash, JSON.stringify(record.problems), operation.id, operation.fingerprint, nowMs, nowMs);
}

/** What came of a request, once all of it was tried. */
export function finishManagedBotLibraryRecord({ botId, ruleId, problems }: Pick<ManagedBotLibraryRecord, 'botId' | 'ruleId' | 'problems'>, nowMs: number): void {
  database().prepare('UPDATE managed_bot_library SET rule_id = ?, problems = ?, updated_at = ? WHERE bot_id = ?').run(ruleId, JSON.stringify(problems), nowMs, botId);
}

export type ManagedBotLibraryPatch = Pick<ManagedBotLibraryRecord, 'version' | 'purposeHash' | 'instructionsHash' | 'ruleHash'>;

/** False when somebody else updated the bot since `fromVersion`. */
export function updateManagedBotLibraryRecord(botId: string, fromVersion: number, patch: ManagedBotLibraryPatch, nowMs: number): boolean {
  return database().prepare('UPDATE managed_bot_library SET version = ?, purpose_hash = ?, instructions_hash = ?, rule_hash = ?, updated_at = ? WHERE bot_id = ? AND version = ?')
    .run(patch.version, patch.purposeHash, patch.instructionsHash, patch.ruleHash, nowMs, botId, fromVersion).changes === 1;
}

export function getManagedBotLibraryRecord(botId: string): ManagedBotLibraryRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_library WHERE bot_id = ?').get<Row>(botId);
  return row ? fromRow(row) : null;
}

export const listManagedBotLibraryRecords = (): ManagedBotLibraryRecord[] =>
  database().prepare('SELECT * FROM managed_bot_library ORDER BY created_at, rowid').all<Row>().map(fromRow);
