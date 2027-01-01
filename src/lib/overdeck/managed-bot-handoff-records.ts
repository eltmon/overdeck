/**
 * PAN-8198: what one managed bot asked another one, in `overdeck.db` (`managed_bot_handoffs`, `managed_bot_handoff_events`,
 * `managed_bot_peers`). This is the only module that writes them. See docs/managed-bots/rooms.md.
 *
 * Each computer keeps its own row: `out` where the request began, `in` where the bot works on it. Both have the same id and the
 * same correlation id, which also stays the same when that bot asks a third one. A row is written before anything is sent or
 * answered, and the id counts once, so a repeated request never runs twice.
 *
 * The events are append-only; two triggers make the database refuse a change or a deletion. They hold ids and fixed words. The
 * text and the reply are in the row and nowhere else.
 */
import type {
  ManagedBotHandoffEvent,
  ManagedBotHandoffKind,
  ManagedBotHandoffOrigin,
  ManagedBotHandoffStatus,
  ManagedBotPeer,
  ManagedBotPrincipal,
  ManagedBotPrincipalKind,
} from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';
import { managedBotChatSpentUsd } from './managed-bot-spend-records.js';

export type ManagedBotHandoffDirection = 'out' | 'in';

export interface ManagedBotHandoffRecord {
  readonly id: string;
  readonly direction: ManagedBotHandoffDirection;
  readonly correlationId: string;
  /** The other computer; this one when both bots are here. */
  readonly peerHost: string;
  readonly kind: ManagedBotHandoffKind;
  readonly from: string | null;
  readonly to: string;
  /** Every bot the request went through before `to`. */
  readonly chain: readonly string[];
  readonly origin: ManagedBotHandoffOrigin;
  /** `out`: who asked here. `in`: for whom the bot works here. */
  readonly actor: ManagedBotPrincipal;
  readonly projectKey: string | null;
  /** Null: no limit beside that of the bot. */
  readonly skills: readonly string[] | null;
  readonly maxUsd: number | null;
  readonly text: string;
  /** Files of a chat on this computer. */
  readonly files: readonly string[];
  readonly roomId: string | null;
  readonly postId: string | null;
  /** `out`: the job of the bot that asked. */
  readonly jobId: string | null;
  /** `out`: the chat of the bot that asked, which hears the answer. `in`: the chat in which the bot works on it. */
  readonly chatId: string | null;
  /** `in`: what the bot works on in that chat. */
  readonly messageId: string | null;
  readonly status: ManagedBotHandoffStatus;
  readonly code: string | null;
  readonly reply: string | null;
  readonly cancel: 'asked' | 'confirmed' | null;
  /** `out`: how often it was sent and may have arrived. */
  readonly attempts: number;
  /** `out`: the other computer said that it has it. */
  readonly isAcknowledged: boolean;
  /** When to look next; null when nothing is left to do. */
  readonly nextAtMs: number | null;
  readonly createdAtMs: number;
  /** When the status, its code or the stop changed last. */
  readonly updatedAtMs: number;
}

export type NewManagedBotHandoff = Omit<ManagedBotHandoffRecord, 'reply' | 'cancel' | 'attempts' | 'isAcknowledged' | 'updatedAtMs' | 'createdAtMs'>;

export type ManagedBotHandoffOutcome =
  | { readonly kind: 'kept'; readonly handoff: ManagedBotHandoffRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' };

export interface ManagedBotHandoffPatch {
  readonly status?: ManagedBotHandoffStatus;
  readonly code?: string | null;
  readonly reply?: string | null;
  readonly cancel?: 'asked' | 'confirmed';
  readonly attempts?: number;
  readonly isAcknowledged?: boolean;
  readonly nextAtMs?: number | null;
  readonly messageId?: string;
}

export const MANAGED_BOT_HANDOFF_OVER: ReadonlySet<ManagedBotHandoffStatus> = new Set(['answered', 'refused', 'failed', 'cancelled']);

interface Row {
  id: string; direction: ManagedBotHandoffDirection; correlation_id: string; peer_host: string; kind: ManagedBotHandoffKind; from_ref: string | null; to_ref: string; chain: string; origin: string;
  actor_kind: ManagedBotPrincipalKind; actor_id: string; actor_label: string; project_key: string | null; skills: string | null; max_usd: number | null; text: string; files: string;
  room_id: string | null; post_id: string | null; job_id: string | null; chat_id: string | null; message_id: string | null; status: ManagedBotHandoffStatus; code: string | null; reply: string | null;
  cancel: 'asked' | 'confirmed' | null; attempts: number; acknowledged: number; next_at: number | null; created_at: number; updated_at: number; fingerprint: string;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_handoffs` (`id` text NOT NULL, `direction` text NOT NULL, `peer_host` text NOT NULL, `correlation_id` text NOT NULL, `kind` text NOT NULL, `from_ref` text, `to_ref` text NOT NULL, `chain` text NOT NULL, `origin` text NOT NULL, `actor_kind` text NOT NULL, `actor_id` text NOT NULL, `actor_label` text NOT NULL, `project_key` text, `skills` text, `max_usd` real, `text` text NOT NULL, `files` text NOT NULL, `room_id` text, `post_id` text, `job_id` text, `chat_id` text, `message_id` text, `status` text NOT NULL, `code` text, `reply` text, `cancel` text, `attempts` integer NOT NULL DEFAULT 0, `acknowledged` integer NOT NULL DEFAULT 0, `next_at` integer, `bot_id` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`direction`, `peer_host`, `id`))',
  "CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_handoffs_operation` ON `managed_bot_handoffs` (`bot_id`, `actor_kind`, `actor_id`, `operation_id`) WHERE `direction` = 'out'",
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoffs_due` ON `managed_bot_handoffs` (`next_at`) WHERE `next_at` IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoffs_correlation` ON `managed_bot_handoffs` (`correlation_id`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoffs_chat` ON `managed_bot_handoffs` (`chat_id`) WHERE `chat_id` IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoffs_post` ON `managed_bot_handoffs` (`post_id`) WHERE `post_id` IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoffs_room` ON `managed_bot_handoffs` (`room_id`) WHERE `room_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_handoff_events` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `handoff_id` text NOT NULL, `direction` text NOT NULL, `peer_host` text NOT NULL, `correlation_id` text NOT NULL, `event` text NOT NULL, `code` text, `at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_handoff_events_of` ON `managed_bot_handoff_events` (`handoff_id`, `direction`)',
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_handoff_events_no_update` BEFORE UPDATE ON `managed_bot_handoff_events` BEGIN SELECT RAISE(ABORT, 'managed_bot_handoff_events is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_handoff_events_no_delete` BEFORE DELETE ON `managed_bot_handoff_events` BEGIN SELECT RAISE(ABORT, 'managed_bot_handoff_events is append-only'); END",
  'CREATE TABLE IF NOT EXISTS `managed_bot_peers` (`bot_id` text NOT NULL, `peer` text NOT NULL, `label` text NOT NULL, `may_send` integer NOT NULL, `may_receive` integer NOT NULL, `files` integer NOT NULL, `projects` text, `skills` text, `max_usd` real, `revision` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `changed_at` integer NOT NULL, PRIMARY KEY (`bot_id`, `peer`))',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const listOf = (json: string | null): string[] | null => (json === null ? null : JSON.parse(json) as string[]);
const jsonOf = (list: readonly string[] | null): string | null => (list === null ? null : JSON.stringify(list));

function fromRow(row: Row): ManagedBotHandoffRecord {
  return {
    id: row.id, direction: row.direction, correlationId: row.correlation_id, peerHost: row.peer_host, kind: row.kind, from: row.from_ref, to: row.to_ref,
    chain: JSON.parse(row.chain) as string[], origin: JSON.parse(row.origin) as ManagedBotHandoffOrigin, actor: { kind: row.actor_kind, id: row.actor_id, label: row.actor_label },
    projectKey: row.project_key, skills: listOf(row.skills), maxUsd: row.max_usd, text: row.text, files: JSON.parse(row.files) as string[], roomId: row.room_id, postId: row.post_id,
    jobId: row.job_id, chatId: row.chat_id, messageId: row.message_id, status: row.status, code: row.code, reply: row.reply, cancel: row.cancel, attempts: row.attempts,
    isAcknowledged: row.acknowledged === 1, nextAtMs: row.next_at, createdAtMs: row.created_at, updatedAtMs: row.updated_at,
  };
}

type Key = Pick<ManagedBotHandoffRecord, 'id' | 'direction' | 'peerHost'>;

const rowOf = (db: SqliteDatabase, { id, direction, peerHost }: Key): Row | undefined =>
  db.prepare('SELECT * FROM managed_bot_handoffs WHERE direction = ? AND peer_host = ? AND id = ?').get<Row>(direction, peerHost, id);

function appendEvent(db: SqliteDatabase, { id, direction, peerHost, correlationId }: Key & Pick<ManagedBotHandoffRecord, 'correlationId'>, event: string, code: string | null, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_handoff_events (handoff_id, direction, peer_host, correlation_id, event, code, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, direction, peerHost, correlationId, event, code, nowMs);
}

/** Keeps a request. The same operation (`out`) or the same id from the same computer (`in`) gives what is there. */
export function insertManagedBotHandoff(handoff: NewManagedBotHandoff, operation: ManagedBotOperation, nowMs: number): ManagedBotHandoffOutcome {
  const db = database();
  return db.transaction((): ManagedBotHandoffOutcome => {
    const { id, direction, peerHost, actor } = handoff;
    // The bot of this computer, which is the one the operation id belongs to.
    const botId = (direction === 'in' ? handoff.to : handoff.from ?? handoff.to).split('/').at(-1)!;
    const earlier = direction === 'in'
      ? rowOf(db, handoff)
      : db.prepare("SELECT * FROM managed_bot_handoffs WHERE direction = 'out' AND bot_id = ? AND actor_kind = ? AND actor_id = ? AND operation_id = ?").get<Row>(botId, actor.kind, actor.id, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'kept', handoff: fromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    db.prepare(`
      INSERT INTO managed_bot_handoffs (
        id, direction, peer_host, correlation_id, kind, from_ref, to_ref, chain, origin, actor_kind, actor_id, actor_label, project_key, skills, max_usd, text, files,
        room_id, post_id, job_id, chat_id, message_id, status, code, next_at, bot_id, operation_id, fingerprint, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, direction, peerHost, handoff.correlationId, handoff.kind, handoff.from, handoff.to, JSON.stringify(handoff.chain), JSON.stringify(handoff.origin), actor.kind, actor.id, actor.label,
      handoff.projectKey, jsonOf(handoff.skills), handoff.maxUsd, handoff.text, JSON.stringify(handoff.files), handoff.roomId, handoff.postId, handoff.jobId, handoff.chatId, handoff.messageId,
      handoff.status, handoff.code, handoff.nextAtMs, botId, operation.id, operation.fingerprint, nowMs, nowMs,
    );
    appendEvent(db, handoff, handoff.status, handoff.code, nowMs);
    return { kind: 'kept', handoff: fromRow(rowOf(db, handoff)!), replayed: false };
  })();
}

export function getManagedBotHandoff(key: Key): ManagedBotHandoffRecord | null {
  const row = rowOf(database(), key);
  return row ? fromRow(row) : null;
}

/** Changes a request that is not over. What is over stays as it is. Every step that somebody can see is an event. */
export function moveManagedBotHandoff(key: Key, patch: ManagedBotHandoffPatch, nowMs: number): ManagedBotHandoffRecord | null {
  const db = database();
  return db.transaction((): ManagedBotHandoffRecord | null => {
    const row = rowOf(db, key);
    if (!row) return null;
    const before = fromRow(row);
    if (MANAGED_BOT_HANDOFF_OVER.has(before.status)) return before;
    const isNews = (['status', 'code', 'cancel'] as const).some((field) => patch[field] !== undefined && patch[field] !== before[field]);
    const after = { ...before, ...patch, updatedAtMs: isNews ? nowMs : before.updatedAtMs };
    if (MANAGED_BOT_HANDOFF_OVER.has(after.status)) after.nextAtMs = null;
    db.prepare('UPDATE managed_bot_handoffs SET status = ?, code = ?, reply = ?, cancel = ?, attempts = ?, acknowledged = ?, next_at = ?, message_id = ?, updated_at = ? WHERE direction = ? AND peer_host = ? AND id = ?')
      .run(after.status, after.code, after.reply, after.cancel, after.attempts, after.isAcknowledged ? 1 : 0, after.nextAtMs, after.messageId, after.updatedAtMs, key.direction, key.peerHost, key.id);
    if (after.cancel !== before.cancel) appendEvent(db, before, `cancel-${after.cancel}`, null, nowMs);
    if (after.status !== before.status) appendEvent(db, before, after.status, after.code, nowMs);
    return after;
  })();
}

export const listDueManagedBotHandoffs = (nowMs: number): ManagedBotHandoffRecord[] =>
  database().prepare('SELECT * FROM managed_bot_handoffs WHERE next_at <= ? ORDER BY next_at, rowid LIMIT 50').all<Row>(nowMs).map(fromRow);

/** Newest first: what a bot of this computer asked or was asked, what came from these posts, or everything that came from a room. */
export function listManagedBotHandoffs(of: { readonly botId: string } | { readonly postIds: readonly string[] } | { readonly roomId: string }, limit = 'roomId' in of ? -1 : 100): ManagedBotHandoffRecord[] {
  const [where, values] = 'botId' in of ? ['bot_id = ?', [of.botId]] : 'roomId' in of ? ['room_id = ?', [of.roomId]] : [`post_id IN (${of.postIds.map(() => '?').join(', ')})`, of.postIds];
  if (values.length === 0) return [];
  return database().prepare(`SELECT * FROM managed_bot_handoffs WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all<Row>(...values, limit).map(fromRow);
}

/** What posts in rooms of this computer asked for and nobody has stopped, as long as it is not over. */
export const listOpenManagedBotRoomHandoffs = (): ManagedBotHandoffRecord[] =>
  database().prepare("SELECT * FROM managed_bot_handoffs WHERE next_at IS NOT NULL AND room_id IS NOT NULL AND direction = 'out' AND cancel IS NULL").all<Row>().map(fromRow);

/** Every row with this id: two when both bots are on this computer. */
export const findManagedBotHandoffs = (id: string): ManagedBotHandoffRecord[] => database().prepare('SELECT * FROM managed_bot_handoffs WHERE id = ? ORDER BY direction DESC').all<Row>(id).map(fromRow);

/** What the bot in this chat asked others for the request `correlationId`. */
export const listManagedBotHandoffsOnward = (correlationId: string, chatId: string): ManagedBotHandoffRecord[] =>
  database().prepare("SELECT * FROM managed_bot_handoffs WHERE correlation_id = ? AND chat_id = ? AND direction = 'out'").all<Row>(correlationId, chatId).map(fromRow);

/** What a bot of this computer does in this chat for another bot; null for every other chat. */
export function managedBotHandoffOfChat(chatId: string): ManagedBotHandoffRecord | null {
  const row = database().prepare("SELECT * FROM managed_bot_handoffs WHERE chat_id = ? AND direction = 'in'").get<Row>(chatId);
  return row ? fromRow(row) : null;
}

/** What the request behind this chat may still cost here. Null: it has no limit, or there is no request. */
export function managedBotHandoffLeftUsd(chatId: string): number | null {
  const maxUsd = managedBotHandoffOfChat(chatId)?.maxUsd ?? null;
  return maxUsd === null ? null : maxUsd - managedBotChatSpentUsd(chatId);
}

/** The skills of a bot in this chat. A request of another bot can narrow them, never add one. */
export function managedBotSkillsInChat(skills: readonly string[], chatId: string | null): readonly string[] {
  const allowed = chatId === null ? null : managedBotHandoffOfChat(chatId)?.skills ?? null;
  return allowed === null ? skills : skills.filter((skill) => allowed.includes(skill));
}

/** Whether this request already went through the bot `ref`, as the rows of this computer say. The request itself may say less. */
export function hasManagedBotHandoffThrough(correlationId: string, ref: string): boolean {
  return database().prepare('SELECT chain FROM managed_bot_handoffs WHERE correlation_id = ?').all<{ chain: string }>(correlationId).some(({ chain }) => (JSON.parse(chain) as string[]).includes(ref));
}

export function listManagedBotHandoffEvents({ id, direction }: Pick<Key, 'id' | 'direction'>): ManagedBotHandoffEvent[] {
  return database().prepare('SELECT event, code, at FROM managed_bot_handoff_events WHERE handoff_id = ? AND direction = ? ORDER BY seq')
    .all<{ event: string; code: string | null; at: number }>(id, direction).map(({ event, code, at }) => ({ event, code, at: new Date(at).toISOString() }));
}

// Which bots may ask each other.

interface PeerRow {
  peer: string; label: string; may_send: number; may_receive: number; files: number; projects: string | null; skills: string | null; max_usd: number | null; revision: number; operation_id: string; fingerprint: string;
}
const peerFromRow = (row: PeerRow): ManagedBotPeer => ({
  peer: row.peer, label: row.label, send: row.may_send === 1, receive: row.may_receive === 1, files: row.files === 1, projects: listOf(row.projects), skills: listOf(row.skills), maxUsd: row.max_usd, revision: row.revision,
});

export function getManagedBotPeer(botId: string, peer: string): ManagedBotPeer | null {
  const row = database().prepare('SELECT * FROM managed_bot_peers WHERE bot_id = ? AND peer = ?').get<PeerRow>(botId, peer);
  return row ? peerFromRow(row) : null;
}

export const listManagedBotPeers = (botId: string): ManagedBotPeer[] =>
  database().prepare('SELECT * FROM managed_bot_peers WHERE bot_id = ? ORDER BY label, peer').all<PeerRow>(botId).map(peerFromRow);

/** `peer.revision` is the one the operator looked at. */
export function saveManagedBotPeer(botId: string, peer: ManagedBotPeer, operation: ManagedBotOperation, nowMs: number): { readonly kind: 'saved'; readonly peer: ManagedBotPeer } | { readonly kind: 'operation-reused' } | { readonly kind: 'stale'; readonly revision: number } {
  const db = database();
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM managed_bot_peers WHERE bot_id = ? AND peer = ?').get<PeerRow>(botId, peer.peer);
    if (row?.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'saved' as const, peer: peerFromRow(row) } : { kind: 'operation-reused' as const };
    const revision = row?.revision ?? 0;
    if (peer.revision !== revision) return { kind: 'stale' as const, revision };
    db.prepare(`
      INSERT INTO managed_bot_peers (bot_id, peer, label, may_send, may_receive, files, projects, skills, max_usd, revision, operation_id, fingerprint, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id, peer) DO UPDATE SET label = excluded.label, may_send = excluded.may_send, may_receive = excluded.may_receive, files = excluded.files, projects = excluded.projects,
        skills = excluded.skills, max_usd = excluded.max_usd, revision = excluded.revision, operation_id = excluded.operation_id, fingerprint = excluded.fingerprint, changed_at = excluded.changed_at
    `).run(botId, peer.peer, peer.label, peer.send ? 1 : 0, peer.receive ? 1 : 0, peer.files ? 1 : 0, jsonOf(peer.projects), jsonOf(peer.skills), peer.maxUsd, revision + 1, operation.id, operation.fingerprint, nowMs);
    return { kind: 'saved' as const, peer: getManagedBotPeer(botId, peer.peer)! };
  })();
}
