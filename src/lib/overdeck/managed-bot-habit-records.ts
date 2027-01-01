/**
 * PAN-8200: how the bots work with the operator, in `overdeck.db` (`managed_bot_habits`). This is the only module that writes the table.
 *
 * One row for the computer (`machine`) and one for each bot with choices of its own. A habit is a default for a request that says
 * nothing. No row allows anything, so nothing that decides about an access or an approval reads them.
 */
import { type ManagedBotHabitChoices, type ManagedBotHabits, managedBotHabitsFrom, NO_MANAGED_BOT_HABIT_CHOICES } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export const MACHINE_HABITS = 'machine';

export interface ManagedBotHabitRecord { readonly choices: ManagedBotHabitChoices; readonly revision: number }
export type ManagedBotHabitOutcome =
  | { readonly kind: 'saved'; readonly replayed: boolean }
  | { readonly kind: 'stale'; readonly revision: number }
  | { readonly kind: 'operation-reused' };

interface HabitRow { choices: string; revision: number; operation_id: string; fingerprint: string }

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `managed_bot_habits` (`subject` text PRIMARY KEY NOT NULL, `choices` text NOT NULL, `revision` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `updated_at` integer NOT NULL)';
const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

const rowOf = (subject: string): HabitRow | undefined =>
  database().prepare('SELECT choices, revision, operation_id, fingerprint FROM managed_bot_habits WHERE subject = ?').get<HabitRow>(subject);

/** `subject` is the id of a bot, or `MACHINE_HABITS`. */
export function getManagedBotHabits(subject: string): ManagedBotHabitRecord {
  const row = rowOf(subject);
  return row ? { choices: JSON.parse(row.choices) as ManagedBotHabitChoices, revision: row.revision } : { choices: NO_MANAGED_BOT_HABIT_CHOICES, revision: 0 };
}

/** What counts for a bot now. */
export const managedBotHabitsOf = (botId: string): ManagedBotHabits => managedBotHabitsFrom(getManagedBotHabits(botId).choices, getManagedBotHabits(MACHINE_HABITS).choices);

export function saveManagedBotHabits(subject: string, revision: number, choices: ManagedBotHabitChoices, operation: ManagedBotOperation, nowMs: number): ManagedBotHabitOutcome {
  const db = database();
  return db.transaction((): ManagedBotHabitOutcome => {
    const row = rowOf(subject);
    if (row?.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'saved', replayed: true } : { kind: 'operation-reused' };
    if ((row?.revision ?? 0) !== revision) return { kind: 'stale', revision: row?.revision ?? 0 };
    db.prepare(`
      INSERT INTO managed_bot_habits (subject, choices, revision, operation_id, fingerprint, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (subject) DO UPDATE SET choices = excluded.choices, revision = excluded.revision, operation_id = excluded.operation_id, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at
    `).run(subject, JSON.stringify(choices), revision + 1, operation.id, operation.fingerprint, nowMs);
    return { kind: 'saved', replayed: false };
  })();
}
