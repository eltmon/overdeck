/**
 * PAN-8194 WI-3: what goes back to the thread that a managed bot was asked in, in `overdeck.db`. This is the only module that
 * writes `managed_bot_route_deliveries`. See docs/managed-bots/routes.md.
 *
 * One row is one post: an answer, a file, the notes on a change, or one line of Overdeck. Its key is the job, the message that
 * was asked (the turn), the place it goes to, and what it is, so the same post is never stored twice. The place is copied from the
 * turn when the row is made and never changes.
 *
 * A row moves `pending → sending → delivered | failed`, and is `unknown` while nobody can say whether the post arrived. `later` waits
 * for something else first, `blocked` may not go any more (its thread was ended, or somebody lost their access), and `held` waits for the owner in "To approve". The words are deleted
 * when a row is over; `code` is a fixed word.
 */
import { randomBytes } from 'node:crypto';

import type { ManagedBotRouteProvider } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getManagedBotRouteTurn, managedBotRouteDatabase, type ManagedBotRouteTurnRecord } from './managed-bot-route-records.js';

export type ManagedBotRouteDeliveryKind = 'text' | 'answer' | 'file' | 'notes';
export type ManagedBotRouteDeliveryState = 'later' | 'pending' | 'sending' | 'unknown' | 'delivered' | 'failed' | 'blocked' | 'held';

export interface ManagedBotRouteDeliveryRecord {
  readonly seq: number;
  readonly id: string;
  readonly jobId: string | null;
  readonly turnId: string;
  readonly routeId: string;
  readonly provider: ManagedBotRouteProvider;
  readonly installationId: string;
  readonly roomKey: string;
  /** Names the post within its turn: `answer`, `file:<id>`, `waits:<step>`. */
  readonly artifact: string;
  readonly kind: ManagedBotRouteDeliveryKind;
  /** The words, or the notes as JSON; the id of a kept file. Null once it is over. */
  readonly content: string | null;
  readonly state: ManagedBotRouteDeliveryState;
  readonly code: string | null;
  readonly tries: number;
  /** Null: nothing tries it again. */
  readonly nextAtMs: number | null;
  readonly createdAtMs: number;
}

interface DeliveryRow {
  seq: number; id: string; job_id: string | null; turn_id: string; route_id: string; provider: ManagedBotRouteProvider; installation: string; room_key: string; artifact: string;
  kind: ManagedBotRouteDeliveryKind; content: string | null; state: ManagedBotRouteDeliveryState; code: string | null; tries: number; next_at: number | null; created_at: number;
}

const CREATE_TABLE = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_route_deliveries` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `id` text NOT NULL UNIQUE, `job_id` text, `turn_id` text NOT NULL, `route_id` text NOT NULL, `provider` text NOT NULL, `installation` text NOT NULL, `room_key` text NOT NULL, `artifact` text NOT NULL, `kind` text NOT NULL, `content` text, `state` text NOT NULL, `code` text, `tries` integer NOT NULL DEFAULT 0, `next_at` integer, `created_at` integer NOT NULL, UNIQUE (`turn_id`, `provider`, `installation`, `room_key`, `artifact`))',
  "CREATE INDEX IF NOT EXISTS `managed_bot_route_deliveries_open` ON `managed_bot_route_deliveries` (`seq`) WHERE `state` IN ('later', 'pending', 'sending', 'unknown')",
  'CREATE INDEX IF NOT EXISTS `managed_bot_route_deliveries_route` ON `managed_bot_route_deliveries` (`route_id`, `seq`)',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotRouteDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

const fromRow = (row: DeliveryRow): ManagedBotRouteDeliveryRecord => ({
  seq: row.seq, id: row.id, jobId: row.job_id, turnId: row.turn_id, routeId: row.route_id, provider: row.provider, installationId: row.installation, roomKey: row.room_key, artifact: row.artifact,
  kind: row.kind, content: row.content, state: row.state, code: row.code, tries: row.tries, nextAtMs: row.next_at, createdAtMs: row.created_at,
});

export interface NewManagedBotRouteDelivery {
  readonly artifact: string;
  readonly kind: ManagedBotRouteDeliveryKind;
  readonly content: string | null;
  readonly state?: 'later' | 'pending' | 'failed' | 'held';
  readonly code?: string;
}

/** Stores posts for a turn. One that is there already stays as it is. */
export function addManagedBotRouteDeliveries(turn: Pick<ManagedBotRouteTurnRecord, 'id'>, jobId: string | null, posts: readonly NewManagedBotRouteDelivery[], nowMs: number): void {
  const db = database();
  db.transaction(() => {
    for (const { artifact, kind, content, state = 'pending', code = null } of posts) {
      db.prepare(`
        INSERT INTO managed_bot_route_deliveries (id, job_id, turn_id, route_id, provider, installation, room_key, artifact, kind, content, state, code, next_at, created_at)
        SELECT ?, ?, id, route_id, provider, installation, room_key, ?, ?, ?, ?, ?, ?, ? FROM managed_bot_route_turns WHERE id = ? ON CONFLICT DO NOTHING
      `).run(`mbrd_${randomBytes(16).toString('hex')}`, jobId, artifact, kind, content, state, code, state === 'pending' ? nowMs : null, nowMs, turn.id);
    }
  })();
}

export function getManagedBotRouteDelivery(id: string): ManagedBotRouteDeliveryRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_route_deliveries WHERE id = ?').get<DeliveryRow>(id);
  return row ? fromRow(row) : null;
}

/** What may still go out, in the order it was stored. */
export function listOpenManagedBotRouteDeliveries(): ManagedBotRouteDeliveryRecord[] {
  return database().prepare("SELECT * FROM managed_bot_route_deliveries WHERE state = 'later' OR state = 'pending' OR (state IN ('sending', 'unknown') AND next_at IS NOT NULL) ORDER BY seq").all<DeliveryRow>().map(fromRow);
}

/** The kept files that may still go out. */
export function listOpenManagedBotRouteFiles(): string[] {
  return database().prepare("SELECT content AS id FROM managed_bot_route_deliveries WHERE kind = 'file' AND content IS NOT NULL").all<{ id: string }>().map(({ id }) => id);
}

/** The newest posts of a route, for the person who runs this Overdeck. */
export function listManagedBotRouteDeliveries(routeId: string, limit: number): ManagedBotRouteDeliveryRecord[] {
  return database().prepare('SELECT * FROM managed_bot_route_deliveries WHERE route_id = ? ORDER BY seq DESC LIMIT ?').all<DeliveryRow>(routeId, limit).map(fromRow);
}

export function listManagedBotRouteDeliveriesOfChat(chatId: string, limit: number): ManagedBotRouteDeliveryRecord[] {
  return database().prepare(`
    SELECT d.* FROM managed_bot_route_deliveries d JOIN managed_bot_route_turns t ON t.id = d.turn_id JOIN managed_bot_route_threads h ON h.id = t.thread_id WHERE h.chat_id = ? ORDER BY d.seq DESC LIMIT ?
  `).all<DeliveryRow>(chatId, limit).map(fromRow);
}

/** Whether the thread heard already that this step waits. A later message in the chat does not make it news again. */
export function isManagedBotRouteQuestionAsked(routeId: string, effectId: string): boolean {
  return database().prepare('SELECT 1 FROM managed_bot_route_deliveries WHERE route_id = ? AND artifact = ?').get(routeId, `waits:${effectId}`) !== undefined;
}

/** The lines since `sinceMs` that said that a step waits, and have no line yet about what became of it. */
export function listOpenManagedBotRouteQuestions(sinceMs: number): { readonly turnId: string; readonly jobId: string | null; readonly effectId: string }[] {
  return database().prepare(`
    SELECT w.turn_id AS turnId, w.job_id AS jobId, substr(w.artifact, 7) AS effectId FROM managed_bot_route_deliveries w WHERE w.artifact LIKE 'waits:%' AND w.created_at > ?
      AND NOT EXISTS (SELECT 1 FROM managed_bot_route_deliveries d WHERE d.turn_id = w.turn_id AND d.artifact = 'decided:' || substr(w.artifact, 7)) ORDER BY w.seq
  `).all<{ turnId: string; jobId: string | null; effectId: string }>(sinceMs);
}

export interface ManagedBotRouteDeliveryMove {
  readonly state: ManagedBotRouteDeliveryState;
  readonly code?: string | null;
  readonly tries?: number;
  /** Absent: now for `sending`, else never. */
  readonly nextAtMs?: number;
  readonly content?: string;
}

const OVER: readonly ManagedBotRouteDeliveryState[] = ['delivered', 'failed', 'blocked', 'held'];

/** Moves a row that is still in `from`. False: somebody else moved it. */
export function moveManagedBotRouteDelivery(id: string, from: ManagedBotRouteDeliveryState, to: ManagedBotRouteDeliveryMove, nowMs: number): boolean {
  const next = to.nextAtMs ?? (to.state === 'sending' || to.state === 'pending' ? nowMs : null);
  const isOver = OVER.includes(to.state) || (to.state === 'unknown' && next === null);
  return database().prepare(`
    UPDATE managed_bot_route_deliveries SET state = ?, code = ?, tries = COALESCE(?, tries), next_at = ?, content = CASE WHEN ? THEN NULL ELSE COALESCE(?, content) END WHERE id = ? AND state = ?
  `).run(to.state, to.code ?? null, to.tries ?? null, next, isOver ? 1 : 0, to.content ?? null, id, from).changes === 1;
}

/** Lets go of what this connection of a bot has not begun to send, with the words. What is on its way keeps its own end. */
export function blockManagedBotRouteDeliveries(routeId: string, nowMs: number): void {
  for (const { id, state } of listOpenManagedBotRouteDeliveries().filter((delivery) => delivery.routeId === routeId)) {
    if (state === 'later' || state === 'pending') moveManagedBotRouteDelivery(id, state, { state: 'blocked', code: 'route-off' }, nowMs);
  }
}

/** The messages that are in the chat of their bot and have no result yet. */
export function listAskedManagedBotRouteTurns(): ManagedBotRouteTurnRecord[] {
  return database().prepare("SELECT id FROM managed_bot_route_turns WHERE state = 'asked' ORDER BY created_at, id").all<{ id: string }>().flatMap(({ id }) => getManagedBotRouteTurn(id) ?? []);
}

/** The last message that a thread gave to the bot in this chat, in the order of the chat; a step that the bot asks for belongs to it. */
export function newestManagedBotRouteTurnOfChat(chatId: string): ManagedBotRouteTurnRecord | null {
  const row = database().prepare(`
    SELECT u.id FROM managed_bot_route_turns u JOIN managed_bot_route_threads t ON t.id = u.thread_id JOIN managed_bot_chat_messages m ON m.id = u.message_id
    WHERE t.chat_id = ? AND t.ended_at IS NULL ORDER BY m.seq DESC LIMIT 1
  `).get<{ id: string }>(chatId);
  return row ? getManagedBotRouteTurn(row.id) : null;
}

/** The result of a message is stored, in `posts` or nowhere. Both happen, or neither. */
export function finishManagedBotRouteTurn(turn: Pick<ManagedBotRouteTurnRecord, 'id'>, jobId: string | null, code: string, posts: readonly NewManagedBotRouteDelivery[], nowMs: number): void {
  const db = database();
  db.transaction(() => {
    const changed = db.prepare("UPDATE managed_bot_route_turns SET state = 'over', code = ? WHERE id = ? AND state = 'asked'").run(code, turn.id).changes;
    if (changed === 1) addManagedBotRouteDeliveries(turn, jobId, posts, nowMs);
  })();
}
