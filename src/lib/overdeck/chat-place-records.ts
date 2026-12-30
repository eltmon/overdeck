/**
 * PAN-7895: the Slack channels and Google Chat spaces in which the owner has used Overdeck, in
 * `overdeck.db` (`chat_places`), so that each one is offered to them once.
 *
 * This is the only module that reads or writes the table. A row holds ids, the name of the place and
 * two times: no message text and no person. `done_at` is null while the notice in "Needs you" is open.
 *
 * The table is created here, idempotently, the first time each database handle is used (the
 * `foreign-message-records.ts` pattern).
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

export interface ChatPlaceRef {
  readonly provider: 'slack' | 'google-chat';
  readonly installationId: string;
  readonly place: string;
}

export interface OpenChatPlace extends ChatPlaceRef {
  /** The name as the service gives it, null when it gave none. */
  readonly label: string | null;
  readonly offeredAtMs: number;
}

export interface NewChatPlace extends ChatPlaceRef {
  readonly label: string | null;
  /** Nobody needs a notice of it. */
  readonly done: boolean;
  readonly now: number;
}

interface Row {
  provider: ChatPlaceRef['provider'];
  installation_id: string;
  place: string;
  label: string | null;
  offered_at: number;
}

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `chat_places` (`provider` text NOT NULL, `installation_id` text NOT NULL, `place` text NOT NULL, `label` text, `offered_at` integer NOT NULL, `done_at` integer, PRIMARY KEY (`provider`, `installation_id`, `place`))';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

/** Stores a place that is not known yet. True when the row is new. */
export function offerPlace({ provider, installationId, place, label, done, now }: NewChatPlace): boolean {
  return database().prepare(
    'INSERT OR IGNORE INTO chat_places (provider, installation_id, place, label, offered_at, done_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(provider, installationId, place, label, now, done ? now : null).changes === 1;
}

/** Ends the notice of a place. False when there is no open one. */
export function endPlace({ provider, installationId, place }: ChatPlaceRef, now: number): boolean {
  return database().prepare(
    'UPDATE chat_places SET done_at = ? WHERE provider = ? AND installation_id = ? AND place = ? AND done_at IS NULL',
  ).run(now, provider, installationId, place).changes === 1;
}

/** The places whose notice is open, oldest first. */
export function openPlaces(): OpenChatPlace[] {
  return database().prepare('SELECT provider, installation_id, place, label, offered_at FROM chat_places WHERE done_at IS NULL ORDER BY offered_at, place').all<Row>()
    .map((row) => ({ provider: row.provider, installationId: row.installation_id, place: row.place, label: row.label, offeredAtMs: row.offered_at }));
}
