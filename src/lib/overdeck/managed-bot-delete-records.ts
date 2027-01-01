/**
 * PAN-8422: takes the words of a deleted post or room out of `overdeck.db`, and remembers which computer still has to delete its copy
 * (`managed_bot_deletions`, which only this module writes). See docs/managed-bots/rooms.md.
 *
 * - The rows stay without words: a thread needs its first post, and a late delivery of the same request has to find its row, so
 *   that it runs nothing. So this module empties rows that other stores write: posts and runs of rooms, requests, chats, jobs and
 *   the session behind a chat. Files on disk go before that (`services/managed-bots/rooms-delete.ts`).
 * - Every copy at a bot is one ask, for this computer as well. `done` is what the other side has confirmed, and `gone` is a
 *   computer that is not linked any more.
 * - The transcript of a session is never touched. The session is hidden by `conversations.content_deleted_at`.
 */
import { basename } from 'node:path';

import type { SqliteDatabase } from '../database/driver.js';
import { forgetDiscoveredSessionContent } from './discovered-sessions.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import { getManagedBotChat } from './managed-bot-chat-records.js';
import { keepManagedBotHostContext } from './managed-bot-context.js';
import { getManagedBotHandoff, listManagedBotHandoffs, listManagedBotHandoffsOnward, managedBotHandoffOfChat, type ManagedBotHandoffRecord, moveManagedBotHandoff } from './managed-bot-handoff-records.js';
import { getManagedBotRoomPost, listManagedBotRoomPosts, type ManagedBotRoomPostRecord } from './managed-bot-room-records.js';
import { managedBotJobOfTerminal } from './managed-bot-runner.js';

export interface ManagedBotDeletionRecord {
  /** The computer with the copy; this one when the bot is here. */
  readonly peerHost: string;
  /** `handoff`: a request, and `ref` is its id. `turn`: an agent that works there for a bot of this computer, and `ref` is its job. */
  readonly kind: 'handoff' | 'turn';
  readonly ref: string;
  /** What was deleted here; null when another computer asked. */
  readonly roomId: string | null;
  readonly postId: string | null;
  readonly state: 'asked' | 'done' | 'gone';
  readonly code: string | null;
  readonly attempts: number;
  /** When to ask next. */
  readonly nextAtMs: number | null;
}
export type ManagedBotDeletionCause = Pick<ManagedBotDeletionRecord, 'roomId' | 'postId'>;
type Key = Pick<ManagedBotDeletionRecord, 'peerHost' | 'kind' | 'ref'>;
type HandoffKey = Pick<ManagedBotHandoffRecord, 'id' | 'direction' | 'peerHost'>;

interface Row { peer_host: string; kind: 'handoff' | 'turn'; ref: string; room_id: string | null; post_id: string | null; state: 'asked' | 'done' | 'gone'; code: string | null; attempts: number; next_at: number | null }

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_deletions` (`peer_host` text NOT NULL, `kind` text NOT NULL, `ref` text NOT NULL, `room_id` text, `post_id` text, `state` text NOT NULL, `code` text, `attempts` integer NOT NULL DEFAULT 0, `next_at` integer, `created_at` integer NOT NULL, PRIMARY KEY (`peer_host`, `kind`, `ref`))',
  "CREATE INDEX IF NOT EXISTS `managed_bot_deletions_due` ON `managed_bot_deletions` (`next_at`) WHERE `state` = 'asked'",
  'CREATE INDEX IF NOT EXISTS `managed_bot_deletions_room` ON `managed_bot_deletions` (`room_id`) WHERE `room_id` IS NOT NULL',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    // Each store makes its tables when it is asked first, and the statements here go over all of them.
    getManagedBotChat('');
    getManagedBotRoomPost('');
    getManagedBotHandoff({ id: '', direction: 'in', peerHost: '' });
    tableReady.add(db);
  }
  return db;
}

const fromRow = (row: Row): ManagedBotDeletionRecord =>
  ({ peerHost: row.peer_host, kind: row.kind, ref: row.ref, roomId: row.room_id, postId: row.post_id, state: row.state, code: row.code, attempts: row.attempts, nextAtMs: row.next_at });

/** Keeps an ask. One that is there already stays what it is, and an open one is looked at again now. */
function ask({ peerHost, kind, ref }: Key, { roomId, postId }: ManagedBotDeletionCause, nowMs: number): void {
  database().prepare(`
    INSERT INTO managed_bot_deletions (peer_host, kind, ref, room_id, post_id, state, next_at, created_at) VALUES (?, ?, ?, ?, ?, 'asked', ?, ?)
    ON CONFLICT (peer_host, kind, ref) DO UPDATE SET next_at = excluded.next_at WHERE state = 'asked'
  `).run(peerHost, kind, ref, roomId, postId, nowMs, nowMs);
}

/** The asks whose time has come. */
export const listDueManagedBotDeletions = (nowMs: number): ManagedBotDeletionRecord[] =>
  database().prepare("SELECT * FROM managed_bot_deletions WHERE state = 'asked' AND next_at <= ? ORDER BY next_at, rowid LIMIT 50").all<Row>(nowMs).map(fromRow);

/** What was asked for deletions in this room and is not confirmed. */
export const listOpenManagedBotRoomDeletions = (roomId: string): ManagedBotDeletionRecord[] =>
  database().prepare("SELECT * FROM managed_bot_deletions WHERE room_id = ? AND state <> 'done' ORDER BY created_at, rowid").all<Row>(roomId).map(fromRow);

/** How an open ask went. One that is over stays as it is. */
export function moveManagedBotDeletion({ peerHost, kind, ref }: Key, to: Pick<ManagedBotDeletionRecord, 'state' | 'code' | 'attempts' | 'nextAtMs'>): void {
  database().prepare("UPDATE managed_bot_deletions SET state = ?, code = ?, attempts = ?, next_at = ? WHERE peer_host = ? AND kind = ? AND ref = ? AND state = 'asked'").run(to.state, to.code, to.attempts, to.nextAtMs, peerHost, kind, ref);
}

/** This computer is not linked any more, so nobody can ask it. Linking it again brings nothing back. */
export function endManagedBotDeletionsAt(peerHost: string): void {
  database().prepare("UPDATE managed_bot_deletions SET state = 'gone', code = 'host-not-linked', next_at = NULL WHERE peer_host = ? AND state = 'asked'").run(peerHost);
}

const emptyHandoff = ({ direction, peerHost, id }: HandoffKey): void => {
  database().prepare("UPDATE managed_bot_handoffs SET text = '', reply = NULL, files = '[]', fingerprint = '' WHERE direction = ? AND peer_host = ? AND id = ?").run(direction, peerHost, id);
};

/** Calls off a request that began here, empties it, and asks the computer of the bot to do the same. One that never left has no copy there. */
export function deleteManagedBotRequest(handoff: ManagedBotHandoffRecord, cause: ManagedBotDeletionCause, nowMs: number): void {
  database().transaction(() => {
    const attempts = moveManagedBotHandoff(handoff, { status: 'cancelled', code: 'post-deleted' }, nowMs)?.attempts ?? 0;
    emptyHandoff(handoff);
    if (attempts > 0) ask({ peerHost: handoff.peerHost, kind: 'handoff', ref: handoff.id }, cause, nowMs);
  })();
}

/** The first post of the thread of `post`. An answer names a post of its room, and never one that came after it. */
function rootOf(post: ManagedBotRoomPostRecord, posts: ReadonlyMap<string, ManagedBotRoomPostRecord>): string {
  let root = post;
  for (let parent = posts.get(post.parentId ?? ''); parent && parent.seq < root.seq; parent = posts.get(parent.parentId ?? '')) root = parent;
  return root.id;
}

/**
 * A later request of the thread quotes what was said before it (`requestText` in `rooms-posts.ts`). Here it keeps only its own
 * post. The copy at its bot goes when the work on it is over, because nobody called that off.
 */
function unquoteManagedBotRoomPost(postId: string, nowMs: number): void {
  const db = database();
  db.transaction(() => {
    const post = getManagedBotRoomPost(postId);
    if (!post || post.code === 'not-posted') return;
    const posts = new Map(listManagedBotRoomPosts(post.roomId).map((other) => [other.id, other]));
    const root = rootOf(post, posts);
    // A direct post is quoted only in a direct one.
    const later = [...posts.values()].filter((other) => other.seq > post.seq && other.state === 'posted' && (!post.isDirect || other.isDirect) && rootOf(other, posts) === root);
    for (const handoff of listManagedBotHandoffs({ postIds: later.map(({ id }) => id) }, -1)) {
      const { text } = posts.get(handoff.postId!)!;
      if (handoff.direction !== 'out' || handoff.text === text) continue;
      db.prepare("UPDATE managed_bot_handoffs SET text = ?, fingerprint = '' WHERE direction = 'out' AND peer_host = ? AND id = ?").run(text, handoff.peerHost, handoff.id);
      if (handoff.attempts > 0) ask({ peerHost: handoff.peerHost, kind: 'handoff', ref: handoff.id }, { roomId: post.roomId, postId }, nowMs);
    }
  })();
}

/** Empties a post with the answers of bots to it, and calls the work on it off. False when it is not there or was deleted before. */
export function deleteManagedBotRoomPost(postId: string, nowMs: number): boolean {
  const db = database();
  return db.transaction((): boolean => {
    const post = getManagedBotRoomPost(postId);
    if (!post || post.state === 'deleted') return false;
    db.prepare("UPDATE managed_bot_room_posts SET state = 'deleted', code = ?, text = '', files = '[]', fingerprint = '' WHERE id = ?").run(post.state === 'posted' ? null : 'not-posted', postId);
    db.prepare("UPDATE managed_bot_room_runs SET stopped = 1, code = CASE WHEN handoff_id IS NULL THEN 'post-deleted' ELSE code END, updated_at = ? WHERE post_id = ?").run(nowMs, postId);
    db.prepare('DELETE FROM managed_bot_chat_files WHERE message_id = ?').run(postId);
    for (const handoff of listManagedBotHandoffs({ postIds: [postId] }, -1)) deleteManagedBotRequest(handoff, { roomId: post.roomId, postId }, nowMs);
    unquoteManagedBotRoomPost(postId, nowMs);
    return true;
  })();
}

/** Deletes a room with everything in it. The work on its posts is called off, and the asks outlive the room. */
export function deleteManagedBotRoom(roomId: string, nowMs: number): void {
  const db = database();
  db.transaction(() => {
    for (const handoff of listManagedBotHandoffs({ roomId })) deleteManagedBotRequest(handoff, { roomId, postId: handoff.postId }, nowMs);
    db.prepare('DELETE FROM managed_bot_room_runs WHERE post_id IN (SELECT id FROM managed_bot_room_posts WHERE room_id = ?)').run(roomId);
    for (const table of ['managed_bot_room_posts', 'managed_bot_room_members']) db.prepare(`DELETE FROM ${table} WHERE room_id = ?`).run(roomId);
    db.prepare('DELETE FROM managed_bot_chat_files WHERE chat_id = ?').run(roomId);
    db.prepare('DELETE FROM managed_bot_rooms WHERE id = ?').run(roomId);
  })();
}

// The copy at the bot.

/** The chat in which a bot of this computer works on a request. It is there before the request is kept (`take` in `rooms-handoff.ts`). */
export function managedBotChatOfRequest(id: string, from: string): string | null {
  const row = getManagedBotHandoff({ id, direction: 'in', peerHost: from });
  if (row?.chatId) return row.chatId;
  return database().prepare('SELECT id FROM managed_bot_chats WHERE thread_key = ? AND installation = ?').get<{ id: string }>(`thread:handoff:${id}`, from)?.id ?? null;
}

/** Closes the chat, so that nothing new comes in while its work ends, and deletes what the bot in it asked others for the request. */
export function closeManagedBotChatForDeletion(chatId: string, cause: ManagedBotDeletionCause, nowMs: number): void {
  const db = database();
  db.transaction(() => {
    db.prepare('UPDATE managed_bot_chats SET closed_at = COALESCE(closed_at, ?) WHERE id = ?').run(nowMs, chatId);
    const correlationId = managedBotHandoffOfChat(chatId)?.correlationId;
    for (const onward of correlationId === undefined ? [] : listManagedBotHandoffsOnward(correlationId, chatId)) deleteManagedBotRequest(onward, cause, nowMs);
  })();
}

/** Empties a request that a bot of this computer got. Its work is over by then. */
export function emptyManagedBotRequest(key: HandoffKey, nowMs: number): void {
  database().transaction(() => {
    moveManagedBotHandoff(key, { status: 'cancelled', cancel: 'confirmed', code: 'post-deleted' }, nowMs);
    emptyHandoff(key);
  })();
}

/** The job of a chat has the id of its first message in its operation id (`bindManagedBotChatJob`), also when the chat has let go of it. */
const JOBS_OF_CHAT = 'SELECT j.id FROM managed_bot_jobs j JOIN managed_bot_chat_messages m ON m.id = substr(j.operation_id, 1, length(j.operation_id) - 9) WHERE m.chat_id = ?';

/** The conversations that were ever behind this chat on this computer, also those after a `/clear`. */
export function managedBotChatSessions(chatId: string): { readonly id: string; readonly name: string; readonly terminal: string }[] {
  if (getManagedBotChat(chatId) === null) return [];
  return database().prepare(`
    WITH RECURSIVE chain(id) AS (
      SELECT id FROM conversations WHERE name IN (SELECT runner_id FROM managed_bot_jobs WHERE runner_kind = 'conversation' AND id IN (${JOBS_OF_CHAT}))
      UNION SELECT c.cleared_to_conv_id FROM conversations c JOIN chain ON c.id = chain.id WHERE c.cleared_to_conv_id IS NOT NULL
    ) SELECT c.id, c.name, COALESCE(c.tmux_session, 'conv-' || c.name) AS terminal FROM conversations c JOIN chain ON c.id = chain.id
  `).all<{ id: string; name: string; terminal: string }>(chatId);
}

/** The jobs of this chat whose agent works on another computer, as `@<computer>/<job>`. */
const jobsAway = (chatId: string): { readonly ref: string; readonly peerHost: string }[] =>
  database().prepare(`SELECT id, runner_id AS runner FROM managed_bot_jobs WHERE runner_id LIKE '@%' AND id IN (${JOBS_OF_CHAT})`).all<{ id: string; runner: string }>(chatId)
    .map(({ id, runner }) => ({ ref: id, peerHost: runner.slice(1, runner.indexOf('/')) }));

/** The other computers that hear of the deletions in this room: those with the bot, and those where the agent of a bot of this computer works. */
export function managedBotRoomDeletionHosts(roomId: string, here: string): string[] {
  return [...new Set(listOpenManagedBotRoomDeletions(roomId).filter(({ state }) => state === 'asked').flatMap(({ kind, ref, peerHost }) =>
    (peerHost !== here ? [peerHost] : kind === 'turn' ? [] : jobsAway(managedBotChatOfRequest(ref, here) ?? '').map((job) => job.peerHost))))];
}

/** Hides a session from every list and search, and empties what was read out of its transcript. */
function emptySession(db: SqliteDatabase, { id, name }: { readonly id: string; readonly name: string }, nowMs: number): void {
  for (const table of ['conversation_scheduled_messages', 'conversation_bookmarks']) db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(id);
  // It keeps the beginning of every message, to know who sent it.
  db.prepare('DELETE FROM message_origins WHERE session = (SELECT tmux_session FROM conversations WHERE id = ?)').run(id);
  db.prepare("DELETE FROM favorites WHERE type = 'conversation' AND item_id = ?").run(name);
  db.prepare("UPDATE conversations SET title = 'Deleted post', title_source = 'manual', archived_at = COALESCE(archived_at, ?), content_deleted_at = ? WHERE id = ?").run(nowMs, nowMs, id);
  const transcripts = new Set(db.prepare('SELECT locator FROM conversation_files WHERE conversation_id = ?').all<{ locator: string }>(id).map(({ locator }) => locator));
  for (const locator of transcripts) forgetDiscoveredSessionContent(locator);
  for (const { path } of db.prepare('SELECT path FROM transcript_index').all<{ path: string }>()) {
    if (!transcripts.has(basename(path, '.jsonl'))) continue;
    for (const table of ['transcript_outline', 'transcript_facts', 'transcript_index']) db.prepare(`DELETE FROM ${table} WHERE path = ?`).run(path);
  }
}

/** The events of an agent that can quote what it read: the file or the search of a tool call, a question, an answer. */
const QUOTING_EVENTS = ['agent.activity_changed', 'agent.waiting_started', 'agent.permission_requested', 'agent.channel_reply', 'agent.output_received'];
/** A clock that was set back must not hide an event. */
const CLOCK_MS = 3_600_000;

/** Deletes what the sessions of this chat did, out of the event log. Later events of them are refused (`isDeletedManagedBotSession`). */
export function forgetManagedBotChatEvents(chatId: string): void {
  const chat = getManagedBotChat(chatId);
  if (!chat) return;
  const db = database();
  db.transaction(() => {
    for (const terminal of new Set(managedBotChatSessions(chatId).map((session) => session.terminal))) {
      db.prepare(`DELETE FROM events WHERE type IN (${QUOTING_EVENTS.map(() => '?').join(', ')}) AND timestamp >= ? AND json_extract(payload, '$.agentId') = ?`).run(...QUOTING_EVENTS, chat.createdAtMs - CLOCK_MS, terminal);
    }
  })();
}

/** Whether this terminal session worked on something that was deleted. A hook of it can still report after that. */
export const isDeletedManagedBotSession = (terminal: string): boolean =>
  managedBotAuthorityDatabase().prepare('SELECT 1 FROM conversations WHERE tmux_session = ? AND content_deleted_at IS NOT NULL').get(terminal) !== undefined;

/** The chat this job worked for, also when it has let go of it. */
export const managedBotChatOfDeletedJob = (jobId: string): string | null =>
  database().prepare('SELECT m.chat_id AS id FROM managed_bot_jobs j JOIN managed_bot_chat_messages m ON m.id = substr(j.operation_id, 1, length(j.operation_id) - 9) WHERE j.id = ?').get<{ id: string }>(jobId)?.id ?? null;

/** Empties a side chat with its jobs and its sessions. It is never changed in part, and nobody is in it afterwards. An agent on another computer has a copy of its own there. */
export function emptyManagedBotChat(chatId: string, cause: ManagedBotDeletionCause, nowMs: number): void {
  if (getManagedBotChat(chatId) === null) return;
  const db = database();
  db.transaction(() => {
    for (const session of managedBotChatSessions(chatId)) emptySession(db, session, nowMs);
    for (const { ref, peerHost } of jobsAway(chatId)) ask({ peerHost, kind: 'turn', ref }, cause, nowMs);
    db.prepare(`DELETE FROM managed_bot_notes WHERE job_id IN (${JOBS_OF_CHAT})`).run(chatId);
    db.prepare(`UPDATE managed_bot_jobs SET text = '', fingerprint = '' WHERE id IN (${JOBS_OF_CHAT})`).run(chatId);
    db.prepare("UPDATE managed_bot_chat_messages SET text = '', files = '[]', fingerprint = '', status = CASE WHEN status IN ('waiting', 'sending', 'running', 'unknown') THEN 'cancelled' ELSE status END WHERE chat_id = ?").run(chatId);
    db.prepare('DELETE FROM managed_bot_chat_files WHERE chat_id = ?').run(chatId);
    db.prepare('DELETE FROM managed_bot_chat_members WHERE chat_id = ?').run(chatId);
    db.prepare('UPDATE managed_bot_chats SET title = NULL, closed_at = COALESCE(closed_at, ?), revision = revision + 1 WHERE id = ?').run(nowMs, chatId);
    keepManagedBotHostContext(chatId, null);
  })();
}

/**
 * Whether this terminal session works on a request of a room, of another bot, or of a bot of another computer. Nothing of it goes
 * into the memory of a project: that would be one more copy of the words, which nobody finds again.
 */
export function isManagedBotRequestSession(session: string): boolean {
  const jobId = managedBotJobOfTerminal(session);
  if (jobId === null) return false;
  const row = database().prepare('SELECT c.thread_key FROM managed_bot_jobs j JOIN managed_bot_chat_messages m ON m.id = substr(j.operation_id, 1, length(j.operation_id) - 9) JOIN managed_bot_chats c ON c.id = m.chat_id WHERE j.id = ?').get<{ thread_key: string }>(jobId);
  return row !== undefined && /^(?:thread:handoff:|mbj_)/.test(row.thread_key);
}
