/**
 * PAN-8188: the chats of the managed bots, in `overdeck.db` (`managed_bot_chats`,
 * `managed_bot_chat_members`, `managed_bot_chat_messages`). This is the only module that writes them
 * (a project key rename also updates `managed_bot_chats`, see `project-key-rename.ts`).
 *
 * - One Home per bot, computer and person, and one side chat per bot, computer, person and task or outside
 *   thread. A unique index holds this, so two first messages at the same moment get one chat.
 * - What a person reads comes from here, not from a transcript. So a chat keeps its history when the
 *   conversation behind it is replaced, and a chat shows nobody the transcript of another one.
 * - Who may read is a row in `managed_bot_chat_members`. It names the last message from before the person came in,
 *   and nothing up to that one is ever shown to them. The owner's row starts at zero.
 * - A message is stored before anybody is told so. An operation id counts once per computer and bot.
 *
 * The live right of a person at the bot is not here: `services/managed-bots/chats-binding.ts` asks for it at
 * each call.
 */
import type {
  ManagedBotChatFile,
  ManagedBotChatKind,
  ManagedBotChatMember,
  ManagedBotChatMessage,
  ManagedBotChatMessageStatus,
  ManagedBotJobNote,
  ManagedBotPrincipal,
  ManagedBotPrincipalKind,
  ManagedBotRuntime,
} from '@overdeck/contracts';
import { MANAGED_BOT_CHAT_MAX_WAITING } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotChatRecord {
  readonly id: string;
  readonly botId: string;
  readonly hostId: string;
  readonly kind: ManagedBotChatKind;
  /** Empty for a Home; the task or outside thread of a side chat. */
  readonly threadKey: string;
  /** For whom the bot works here. Everybody else in the chat only reads and writes in it. */
  readonly owner: ManagedBotPrincipal;
  readonly installation: string;
  readonly source: string;
  /** Null until the first message, or a person, names it. */
  readonly title: string | null;
  readonly projectKey: string | null;
  /** What this chat runs with. Fixed for a side chat; a Home follows the bot. */
  readonly runtime: ManagedBotRuntime;
  /** The conversation behind it; null until the first message. */
  readonly conversation: string | null;
  /** The job that conversation works on (`managed_bot_jobs`). */
  readonly jobId: string | null;
  readonly adoptedConversation: string | null;
  readonly createdAtMs: number;
  readonly closedAtMs: number | null;
  readonly revision: number;
}

export type NewManagedBotChat = Pick<ManagedBotChatRecord,
  'id' | 'botId' | 'hostId' | 'kind' | 'threadKey' | 'owner' | 'installation' | 'source' | 'title' | 'projectKey' | 'runtime'> & { readonly hostIsLocal: boolean };

export interface ManagedBotChatMessageRecord {
  readonly seq: number;
  readonly id: string;
  readonly chatId: string;
  readonly from: ManagedBotChatMessage['from'];
  readonly author: ManagedBotPrincipal | null;
  readonly text: string;
  readonly files: readonly ManagedBotChatFile[];
  readonly status: ManagedBotChatMessageStatus | null;
  readonly code: string | null;
  readonly createdAtMs: number;
}

export type ManagedBotChatMessageOutcome =
  | { readonly kind: 'stored'; readonly message: ManagedBotChatMessageRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' }
  | { readonly kind: 'too-many-waiting' }
  | { readonly kind: 'closed' };

interface ChatRow {
  id: string;
  bot_id: string;
  host_id: string;
  kind: ManagedBotChatKind;
  thread_key: string;
  owner_kind: ManagedBotPrincipalKind;
  owner_id: string;
  owner_label: string;
  installation: string;
  source: string;
  title: string | null;
  project_key: string | null;
  harness: ManagedBotRuntime['harness'];
  model: string;
  effort: ManagedBotRuntime['effort'];
  conversation: string | null;
  job_id: string | null;
  adopted_conversation: string | null;
  created_at: number;
  closed_at: number | null;
  revision: number;
}

interface MessageRow {
  seq: number;
  id: string;
  chat_id: string;
  sender: ManagedBotChatMessage['from'];
  author_kind: ManagedBotPrincipalKind | null;
  author_id: string | null;
  author_label: string | null;
  text: string;
  files: string;
  status: ManagedBotChatMessageStatus | null;
  code: string | null;
  created_at: number;
  fingerprint: string | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_chats` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `kind` text NOT NULL, `thread_key` text NOT NULL, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `title` text, `project_key` text, `harness` text NOT NULL, `model` text NOT NULL, `effort` text NOT NULL, `conversation` text, `job_id` text, `adopted_conversation` text, `created_at` integer NOT NULL, `closed_at` integer, `revision` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_key` ON `managed_bot_chats` (`host_id`, `bot_id`, `kind`, `owner_kind`, `owner_id`, `thread_key`)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_conversation` ON `managed_bot_chats` (`conversation`) WHERE `conversation` IS NOT NULL',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_job` ON `managed_bot_chats` (`job_id`) WHERE `job_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_chat_members` (`chat_id` text NOT NULL, `kind` text NOT NULL, `id` text NOT NULL, `label` text NOT NULL, `after_seq` integer NOT NULL, `read_seq` integer NOT NULL, `joined_at` integer NOT NULL, PRIMARY KEY (`chat_id`, `kind`, `id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_chat_members_who` ON `managed_bot_chat_members` (`kind`, `id`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_chat_messages` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `id` text NOT NULL UNIQUE, `chat_id` text NOT NULL, `host_id` text NOT NULL, `bot_id` text NOT NULL, `sender` text NOT NULL, `author_kind` text, `author_id` text, `author_label` text, `text` text NOT NULL, `files` text NOT NULL, `status` text, `code` text, `operation_id` text, `fingerprint` text, `created_at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_chat_messages_chat` ON `managed_bot_chat_messages` (`chat_id`, `seq`)',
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

/** Runs `run` in one transaction with whatever the stores it calls write. */
export function inManagedBotChatTransaction<T>(run: () => T): T {
  return database().transaction(run)();
}

const chatFromRow = (row: ChatRow): ManagedBotChatRecord => ({
  id: row.id, botId: row.bot_id, hostId: row.host_id, kind: row.kind, threadKey: row.thread_key,
  owner: { kind: row.owner_kind, id: row.owner_id, label: row.owner_label }, installation: row.installation, source: row.source,
  title: row.title, projectKey: row.project_key, runtime: { harness: row.harness, model: row.model, effort: row.effort },
  conversation: row.conversation, jobId: row.job_id, adoptedConversation: row.adopted_conversation,
  createdAtMs: row.created_at, closedAtMs: row.closed_at, revision: row.revision,
});

const messageFromRow = (row: MessageRow): ManagedBotChatMessageRecord => ({
  seq: row.seq, id: row.id, chatId: row.chat_id, from: row.sender,
  author: row.author_kind === null || row.author_id === null ? null : { kind: row.author_kind, id: row.author_id, label: row.author_label ?? row.author_id },
  text: row.text, files: JSON.parse(row.files) as ManagedBotChatFile[], status: row.status, code: row.code, createdAtMs: row.created_at,
});

export function getManagedBotChat(id: string): ManagedBotChatRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chats WHERE id = ?').get<ChatRow>(id);
  return row ? chatFromRow(row) : null;
}

/** The chat this conversation is behind, or that its owner went on with it from. */
export function managedBotChatOfConversation(conversation: string): ManagedBotChatRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chats WHERE conversation = ? OR adopted_conversation = ?').get<ChatRow>(conversation, conversation);
  return row ? chatFromRow(row) : null;
}

/** The chat with this key, made now when there is none. Its owner is its first member. */
export function openManagedBotChat(chat: NewManagedBotChat, nowMs: number): { chat: ManagedBotChatRecord; created: boolean } {
  const db = database();
  return db.transaction(() => {
    const created = db.prepare(`
      INSERT INTO managed_bot_chats (
        id, bot_id, host_id, host_local, kind, thread_key, owner_kind, owner_id, owner_label,
        installation, source, title, project_key, harness, model, effort, created_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (host_id, bot_id, kind, owner_kind, owner_id, thread_key) DO NOTHING
    `).run(
      chat.id, chat.botId, chat.hostId, chat.hostIsLocal ? 1 : 0, chat.kind, chat.threadKey,
      chat.owner.kind, chat.owner.id, chat.owner.label, chat.installation, chat.source, chat.title, chat.projectKey,
      chat.runtime.harness, chat.runtime.model, chat.runtime.effort, nowMs,
    ).changes === 1;
    if (created) addMember(db, chat.id, chat.owner, 0, nowMs);
    const row = db.prepare('SELECT * FROM managed_bot_chats WHERE host_id = ? AND bot_id = ? AND kind = ? AND owner_kind = ? AND owner_id = ? AND thread_key = ?')
      .get<ChatRow>(chat.hostId, chat.botId, chat.kind, chat.owner.kind, chat.owner.id, chat.threadKey)!;
    return { chat: chatFromRow(row), created };
  })();
}

function addMember(db: SqliteDatabase, chatId: string, who: ManagedBotPrincipal, afterSeq: number, nowMs: number): boolean {
  return db.prepare('INSERT INTO managed_bot_chat_members (chat_id, kind, id, label, after_seq, read_seq, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, kind, id) DO NOTHING')
    .run(chatId, who.kind, who.id, who.label, afterSeq, afterSeq, nowMs).changes === 1;
}

const lastSeq = (db: SqliteDatabase, chatId: string): number =>
  db.prepare('SELECT MAX(seq) AS seq FROM managed_bot_chat_messages WHERE chat_id = ?').get<{ seq: number | null }>(chatId)?.seq ?? 0;

/** Lets somebody in from now on. False when they were in already; what they could read then does not change. */
export function inviteToManagedBotChat(chatId: string, who: ManagedBotPrincipal, nowMs: number): boolean {
  const db = database();
  return db.transaction(() => addMember(db, chatId, who, lastSeq(db, chatId), nowMs))();
}

export function removeFromManagedBotChat(chatId: string, who: Pick<ManagedBotPrincipal, 'kind' | 'id'>): boolean {
  return database().prepare('DELETE FROM managed_bot_chat_members WHERE chat_id = ? AND kind = ? AND id = ?').run(chatId, who.kind, who.id).changes === 1;
}

export function listManagedBotChatMembers(chatId: string): ManagedBotChatMember[] {
  return database().prepare('SELECT kind, id, label, joined_at FROM managed_bot_chat_members WHERE chat_id = ? ORDER BY joined_at, id')
    .all<{ kind: ManagedBotPrincipalKind; id: string; label: string; joined_at: number }>(chatId)
    .map(({ kind, id, label, joined_at }) => ({ principal: { kind, id, label }, joinedAt: new Date(joined_at).toISOString() }));
}

/** From where on this person may read the chat and how far they have; null when they are not in it. */
export function managedBotChatMembership(chatId: string, who: Pick<ManagedBotPrincipal, 'kind' | 'id'>): { afterSeq: number; readSeq: number } | null {
  const row = database().prepare('SELECT after_seq, read_seq FROM managed_bot_chat_members WHERE chat_id = ? AND kind = ? AND id = ?')
    .get<{ after_seq: number; read_seq: number }>(chatId, who.kind, who.id);
  return row ? { afterSeq: row.after_seq, readSeq: row.read_seq } : null;
}

/** The chats this person is in, Homes first, then by the newest message. */
export function listManagedBotChats(who: Pick<ManagedBotPrincipal, 'kind' | 'id'>): ManagedBotChatRecord[] {
  return database().prepare(`
    SELECT c.* FROM managed_bot_chats c JOIN managed_bot_chat_members m ON m.chat_id = c.id
    WHERE m.kind = ? AND m.id = ?
    ORDER BY c.kind <> 'home', COALESCE((SELECT MAX(created_at) FROM managed_bot_chat_messages WHERE chat_id = c.id AND seq > m.after_seq), c.created_at) DESC, c.id
  `).all<ChatRow>(who.kind, who.id).map(chatFromRow);
}

/** How much of what this person may read is new to them, and when the last of it came. */
export function managedBotChatActivity(chatId: string, who: Pick<ManagedBotPrincipal, 'kind' | 'id'>, seen: { afterSeq: number; readSeq: number }): { unread: number; lastAtMs: number | null } {
  const row = database().prepare(`
    SELECT COUNT(CASE WHEN seq > ? AND (author_kind IS NULL OR author_kind <> ? OR author_id <> ?) THEN 1 END) AS unread, MAX(created_at) AS last_at
    FROM managed_bot_chat_messages WHERE chat_id = ? AND seq > ?
  `).get<{ unread: number; last_at: number | null }>(seen.readSeq, who.kind, who.id, chatId, seen.afterSeq)!;
  return { unread: row.unread, lastAtMs: row.last_at };
}

/** Whether a message of a person still waits or is being worked on. */
export function isManagedBotChatBusy(chatId: string): boolean {
  return database().prepare("SELECT 1 FROM managed_bot_chat_messages WHERE chat_id = ? AND status IN ('waiting', 'sending', 'working', 'unknown') LIMIT 1").get(chatId) !== undefined;
}

/** The newest `limit` messages after `afterSeq`, oldest first. */
export function listManagedBotChatMessages(chatId: string, afterSeq: number, limit: number, beforeSeq: number = Number.MAX_SAFE_INTEGER): ManagedBotChatMessageRecord[] {
  return database().prepare('SELECT * FROM managed_bot_chat_messages WHERE chat_id = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?')
    .all<MessageRow>(chatId, afterSeq, beforeSeq, limit).map(messageFromRow).reverse();
}

export function getManagedBotChatMessage(id: string): ManagedBotChatMessageRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chat_messages WHERE id = ?').get<MessageRow>(id);
  return row ? messageFromRow(row) : null;
}

/** Stores what a person wrote. It waits until it is handed to the agent. */
export function insertManagedBotChatMessage(
  message: { id: string; chat: Pick<ManagedBotChatRecord, 'id' | 'botId' | 'hostId'>; author: ManagedBotPrincipal; text: string; files: readonly ManagedBotChatFile[]; /** Names a chat that has no name yet. */ title: string },
  operation: ManagedBotOperation,
  nowMs: number,
): ManagedBotChatMessageOutcome {
  const db = database();
  const { chat, author } = message;
  return db.transaction((): ManagedBotChatMessageOutcome => {
    const earlier = db.prepare('SELECT * FROM managed_bot_chat_messages WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<MessageRow>(chat.hostId, chat.botId, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'stored', message: messageFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    if (getManagedBotChat(chat.id)?.closedAtMs !== null) return { kind: 'closed' };
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM managed_bot_chat_messages WHERE chat_id = ? AND status = 'waiting'").get<{ n: number }>(chat.id)?.n ?? 0;
    if (waiting >= MANAGED_BOT_CHAT_MAX_WAITING) return { kind: 'too-many-waiting' };
    db.prepare(`
      INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, author_kind, author_id, author_label, text, files, status, operation_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, 'person', ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)
    `).run(message.id, chat.id, chat.hostId, chat.botId, author.kind, author.id, author.label, message.text, JSON.stringify(message.files), operation.id, operation.fingerprint, nowMs);
    db.prepare('UPDATE managed_bot_chats SET title = ? WHERE id = ? AND title IS NULL').run(message.title, chat.id);
    return { kind: 'stored', message: getManagedBotChatMessage(message.id)!, replayed: false };
  })();
}

/** Moves a message on, when it still is where the caller saw it. */
export function moveManagedBotChatMessage(id: string, from: readonly ManagedBotChatMessageStatus[], to: ManagedBotChatMessageStatus, code: string | null): boolean {
  return database().prepare(`UPDATE managed_bot_chat_messages SET status = ?, code = ? WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`)
    .run(to, code, id, ...from).changes === 1;
}

/**
 * What the bot answers in the thread of a job goes into the chat of that job, and so does the fixed refusal.
 * `addManagedBotNote` calls this in its own transaction. A job without a chat has only its thread.
 */
export function noteInManagedBotChat(jobId: string, kind: ManagedBotJobNote['kind'], text: string, id: string, nowMs: number): void {
  const db = database();
  const chat = db.prepare('SELECT * FROM managed_bot_chats WHERE job_id = ?').get<ChatRow>(jobId);
  if (!chat) return;
  db.prepare("INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, text, files, created_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?)")
    .run(id, chat.id, chat.host_id, chat.bot_id, kind === 'reply' ? 'bot' : 'notice', text, nowMs);
}

/** Takes the conversation and its job from behind the chat. The next message starts a new one. */
export function releaseManagedBotChat(chatId: string): void {
  database().prepare('UPDATE managed_bot_chats SET conversation = NULL, job_id = NULL, revision = revision + 1 WHERE id = ?').run(chatId);
}

/** Puts a conversation and its job behind the chat. The history of the chat stays. */
export function bindManagedBotChat(chatId: string, session: { conversation: string; jobId: string; adopted?: boolean }): void {
  database().prepare('UPDATE managed_bot_chats SET conversation = ?, job_id = ?, adopted_conversation = CASE WHEN ? THEN ? ELSE adopted_conversation END, revision = revision + 1 WHERE id = ?')
    .run(session.conversation, session.jobId, session.adopted ? 1 : 0, session.conversation, chatId);
}
