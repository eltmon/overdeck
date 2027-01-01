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

/** Opens the thread of a side chat whose answers go to a connected chat or a tracker (PAN-8194). Others can read those. */
export const ROUTED_CHAT_THREAD = 'route:';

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
  /** How often it was given to an agent. */
  readonly attempt: number;
  /** When it was last given to the agent. */
  readonly sentAtMs: number | null;
  /** The last message in the transcript before that. */
  readonly baseline: string | null;
}

/** What a message can still move on from by itself. */
const OPEN_MESSAGE = "status IN ('waiting', 'sending', 'running')";

export type ManagedBotChatMessageOutcome =
  | { readonly kind: 'stored'; readonly message: ManagedBotChatMessageRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' }
  | { readonly kind: 'too-many-waiting' }
  | { readonly kind: 'unknown-file' }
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
  attempt: number;
  sent_at: number | null;
  baseline: string | null;
  fingerprint: string | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_chats` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `kind` text NOT NULL, `thread_key` text NOT NULL, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `title` text, `project_key` text, `harness` text NOT NULL, `model` text NOT NULL, `effort` text NOT NULL, `conversation` text, `job_id` text, `adopted_conversation` text, `created_at` integer NOT NULL, `closed_at` integer, `revision` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_key` ON `managed_bot_chats` (`host_id`, `bot_id`, `kind`, `owner_kind`, `owner_id`, `thread_key`)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_conversation` ON `managed_bot_chats` (`conversation`) WHERE `conversation` IS NOT NULL',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_chats_job` ON `managed_bot_chats` (`job_id`) WHERE `job_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_chat_members` (`chat_id` text NOT NULL, `kind` text NOT NULL, `id` text NOT NULL, `label` text NOT NULL, `after_seq` integer NOT NULL, `read_seq` integer NOT NULL, `joined_at` integer NOT NULL, PRIMARY KEY (`chat_id`, `kind`, `id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_chat_members_who` ON `managed_bot_chat_members` (`kind`, `id`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_chat_messages` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `id` text NOT NULL UNIQUE, `chat_id` text NOT NULL, `host_id` text NOT NULL, `bot_id` text NOT NULL, `sender` text NOT NULL, `author_kind` text, `author_id` text, `author_label` text, `text` text NOT NULL, `files` text NOT NULL, `status` text, `code` text, `attempt` integer NOT NULL DEFAULT 0, `sent_at` integer, `baseline` text, `answer_id` text, `operation_id` text, `fingerprint` text, `created_at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_chat_messages_chat` ON `managed_bot_chat_messages` (`chat_id`, `seq`)',
  `CREATE INDEX IF NOT EXISTS \`managed_bot_chat_messages_open\` ON \`managed_bot_chat_messages\` (\`chat_id\`) WHERE ${OPEN_MESSAGE}`,
  'CREATE TABLE IF NOT EXISTS `managed_bot_chat_files` (`id` text PRIMARY KEY NOT NULL, `chat_id` text NOT NULL, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `name` text NOT NULL, `type` text NOT NULL, `size` integer NOT NULL, `message_id` text, `created_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_chat_files_loose` ON `managed_bot_chat_files` (`created_at`) WHERE `message_id` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_host_stops` (`job_id` text PRIMARY KEY NOT NULL, `chat_id` text NOT NULL, `over` integer NOT NULL)',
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
  attempt: row.attempt, sentAtMs: row.sent_at, baseline: row.baseline,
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

/** The chat this job works for; null for a job without one. */
export function managedBotChatOfJob(jobId: string): ManagedBotChatRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chats WHERE job_id = ?').get<ChatRow>(jobId);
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

/** Makes a Home a side chat, so that its person can have another Home. */
export function retireManagedBotHome(chatId: string): void {
  database().prepare("UPDATE managed_bot_chats SET kind = 'side', thread_key = 'home:' || id, revision = revision + 1 WHERE id = ? AND kind = 'home'").run(chatId);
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
  return database().prepare("SELECT 1 FROM managed_bot_chat_messages WHERE chat_id = ? AND status IN ('waiting', 'sending', 'running', 'unknown') LIMIT 1").get(chatId) !== undefined;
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

/** What Overdeck itself wrote into the chat under this operation id; null when it did not. */
export function managedBotChatNotice(chatId: string, operationId: string): ManagedBotChatMessageRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chat_messages WHERE chat_id = ? AND operation_id = ? AND author_kind IS NULL').get<MessageRow>(chatId, operationId);
  return row ? messageFromRow(row) : null;
}

/** Why the message is there. Only Overdeck writes one without an author, and its operation id says for what. */
export function managedBotChatMessageCause(id: string): 'chat' | 'rule' | 'work' | 'item' {
  const row = database().prepare('SELECT author_kind, operation_id FROM managed_bot_chat_messages WHERE id = ?').get<Pick<MessageRow, 'author_kind'> & { operation_id: string | null }>(id);
  if (!row || row.author_kind !== null) return 'chat';
  return row.operation_id?.startsWith('mbrun_') ? 'rule' : row.operation_id?.startsWith('work:') || row.operation_id?.startsWith('handoff:') ? 'work' : 'item';
}

/** Stores what a person wrote. It waits until it is handed to the agent. */
export function insertManagedBotChatMessage(
  message: { id: string; chat: Pick<ManagedBotChatRecord, 'id' | 'botId' | 'hostId'>; /** Null: Overdeck itself, about an item (PAN-8190). */ author: ManagedBotPrincipal | null; text: string; /** Ids of what the author has put into the chat. */ files: readonly string[]; /** Names a chat that has no name yet. */ title: string },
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
    const files: ManagedBotChatFile[] = [];
    for (const id of message.files) {
      // Each file goes with one message, and only its own author sends it.
      const file = db.prepare('UPDATE managed_bot_chat_files SET message_id = ? WHERE id = ? AND chat_id = ? AND owner_kind = ? AND owner_id = ? AND message_id IS NULL RETURNING id, name, size')
        .get<ManagedBotChatFile>(message.id, id, chat.id, author?.kind ?? null, author?.id ?? null);
      if (file) files.push({ id: file.id, name: file.name, size: file.size });
    }
    if (files.length !== message.files.length) {
      db.prepare('UPDATE managed_bot_chat_files SET message_id = NULL WHERE message_id = ?').run(message.id);
      return { kind: 'unknown-file' };
    }
    db.prepare(`
      INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, author_kind, author_id, author_label, text, files, status, operation_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, 'person', ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)
    `).run(message.id, chat.id, chat.hostId, chat.botId, author?.kind ?? null, author?.id ?? null, author?.label ?? null, message.text, JSON.stringify(files), operation.id, operation.fingerprint, nowMs);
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

/** The session of this chat runs on a linked computer: `@<computer>/<job>`. */
export const isManagedBotSessionAway = (conversation: string): boolean => conversation.startsWith('@');

/**
 * Notes that the session of this chat on the linked computer has to stop. It is told before anything else of the chat goes
 * there (`chats-away.ts`), however long it is away. `over`: nothing more comes for this job.
 */
export function stopManagedBotChatAway(chatId: string, over: boolean): void {
  const chat = getManagedBotChat(chatId);
  if (chat?.jobId == null || chat.conversation === null || !isManagedBotSessionAway(chat.conversation)) return;
  database().prepare('INSERT INTO managed_bot_host_stops (job_id, chat_id, over) VALUES (?, ?, ?) ON CONFLICT (job_id) DO UPDATE SET over = MAX(over, excluded.over)').run(chat.jobId, chatId, over ? 1 : 0);
}

export function listManagedBotHostStops(chatId: string): { jobId: string; over: boolean }[] {
  return database().prepare('SELECT job_id, over FROM managed_bot_host_stops WHERE chat_id = ? ORDER BY rowid').all<{ job_id: string; over: number }>(chatId)
    .map(({ job_id, over }) => ({ jobId: job_id, over: over === 1 }));
}

/** The linked computer has done it. One that was asked for more meanwhile stays. */
export function dropManagedBotHostStop(stop: { jobId: string; over: boolean }): void {
  database().prepare('DELETE FROM managed_bot_host_stops WHERE job_id = ? AND over = ?').run(stop.jobId, stop.over ? 1 : 0);
}

/** Takes the conversation and its job from behind the chat. The next message starts a new one. */
export function releaseManagedBotChat(chatId: string): void {
  stopManagedBotChatAway(chatId, true);
  database().prepare('UPDATE managed_bot_chats SET conversation = NULL, job_id = NULL, revision = revision + 1 WHERE id = ?').run(chatId);
}

/** Puts a conversation and its job behind the chat. The history of the chat stays. */
export function bindManagedBotChat(chatId: string, session: { conversation: string; jobId: string; adopted?: boolean }): void {
  database().prepare('UPDATE managed_bot_chats SET conversation = ?, job_id = ?, adopted_conversation = CASE WHEN ? THEN ? ELSE adopted_conversation END, revision = revision + 1 WHERE id = ?')
    .run(session.conversation, session.jobId, session.adopted ? 1 : 0, session.conversation, chatId);
}

/** The chats in which a message has to move on, or whose session on a linked computer has to stop. */
export function listManagedBotChatsWithWork(): string[] {
  return database().prepare(`SELECT chat_id AS id FROM managed_bot_chat_messages WHERE ${OPEN_MESSAGE} UNION SELECT chat_id FROM managed_bot_host_stops`).all<{ id: string }>().map(({ id }) => id);
}

/** The messages that have to move on, oldest first. */
export function listOpenManagedBotChatMessages(chatId: string): ManagedBotChatMessageRecord[] {
  return database().prepare(`SELECT * FROM managed_bot_chat_messages WHERE chat_id = ? AND ${OPEN_MESSAGE} ORDER BY seq`).all<MessageRow>(chatId).map(messageFromRow);
}

/**
 * Takes a waiting message, right before it goes to `conversation`. False when somebody took or cancelled it, when
 * another conversation is behind the chat by now, or, without `beside`, when the agent already has a message.
 */
export function claimManagedBotChatMessage(id: string, claim: { conversation: string; baseline: string | null; beside?: boolean }, nowMs: number): boolean {
  return database().prepare(`
    UPDATE managed_bot_chat_messages AS m SET status = 'sending', code = NULL, attempt = attempt + 1, sent_at = ?, baseline = ?
    WHERE id = ? AND status = 'waiting'
      AND EXISTS (SELECT 1 FROM managed_bot_chats WHERE id = m.chat_id AND conversation = ?)
      AND (? OR NOT EXISTS (SELECT 1 FROM managed_bot_chat_messages WHERE chat_id = m.chat_id AND status IN ('sending', 'running')))
  `).run(nowMs, claim.baseline, id, claim.conversation, claim.beside ? 1 : 0).changes === 1;
}

/**
 * The last message that somebody in the chat may not read. A new agent is told only what comes after it, because
 * everybody in the chat can ask the agent what it knows.
 */
export function managedBotChatSharedAfter(chatId: string): number {
  return database().prepare('SELECT MAX(after_seq) AS seq FROM managed_bot_chat_members WHERE chat_id = ?').get<{ seq: number | null }>(chatId)?.seq ?? 0;
}

/** Whether the bot has already said exactly this after the message. */
export function hasManagedBotChatReply(chatId: string, afterSeq: number, text: string): boolean {
  return database().prepare("SELECT 1 FROM managed_bot_chat_messages WHERE chat_id = ? AND seq > ? AND sender = 'bot' AND text = ? LIMIT 1").get(chatId, afterSeq, text) !== undefined;
}

/**
 * Ends the messages of one turn with the answer `text`, which the chat has by now, and notes which answer that is: the
 * order in the chat does not say it, because a message that waits for the next turn stands before the answer of this one.
 */
export function answerManagedBotChatMessages(chatId: string, messages: readonly Pick<ManagedBotChatMessageRecord, 'id' | 'seq'>[], text: string): void {
  const db = database();
  db.transaction(() => {
    // Under an operation id that was used before, the chat can have another text of the same turn: its newest answer.
    const answer = db.prepare("SELECT id FROM managed_bot_chat_messages WHERE chat_id = ? AND seq > ? AND sender = 'bot' ORDER BY text = ? DESC, seq DESC LIMIT 1")
      .get<{ id: string }>(chatId, Math.min(...messages.map(({ seq }) => seq)), text);
    const end = db.prepare(`UPDATE managed_bot_chat_messages SET status = 'answered', code = NULL, answer_id = ? WHERE id = ? AND ${OPEN_MESSAGE}`);
    for (const { id } of messages) end.run(answer?.id ?? null, id);
  })();
}

/** The answer this message got. Messages of one turn have the same one. */
export function managedBotChatAnswerTo(messageId: string): { id: string; text: string } | null {
  return database().prepare('SELECT a.id, a.text FROM managed_bot_chat_messages m JOIN managed_bot_chat_messages a ON a.id = m.answer_id WHERE m.id = ?').get<{ id: string; text: string }>(messageId) ?? null;
}

/** The newest messages that were given to an agent, with the number of the last time. */
export function listSentManagedBotChatMessages(chatId: string, limit: number): { id: string; attempt: number }[] {
  return database().prepare('SELECT id, attempt FROM managed_bot_chat_messages WHERE chat_id = ? AND attempt > 0 ORDER BY seq DESC LIMIT ?').all<{ id: string; attempt: number }>(chatId, limit);
}

/** What was said elsewhere before a chat came to this computer. It is history: nothing of it is handed over. */
export function seedManagedBotChat(chat: ManagedBotChatRecord, earlier: readonly { from: 'person' | 'bot'; author: string | null; text: string }[], nowMs: number): void {
  const insert = database().prepare(`
    INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, author_kind, author_id, author_label, text, files, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)
  `);
  for (const [index, { from, author, text }] of earlier.entries()) {
    const [kind, id] = from === 'person' ? [chat.owner.kind, chat.owner.id] : [null, null];
    insert.run(`${chat.id}_${index}`, chat.id, chat.hostId, chat.botId, from, kind, id, from === 'person' ? author ?? 'A person' : null, text, from === 'person' ? 'answered' : null, nowMs);
  }
}

/** Notes a message that must never run here, because its stop came first. One that is here already stays as it is. */
export function forbidManagedBotChatMessage(id: string, chat: { id: string; hostId: string }, nowMs: number): void {
  database().prepare(`
    INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, text, files, status, code, created_at)
    VALUES (?, ?, ?, '', 'person', '', '[]', 'cancelled', 'interrupted', ?) ON CONFLICT (id) DO NOTHING
  `).run(id, chat.id, chat.hostId, nowMs);
}

export interface ManagedBotChatFileRecord extends ManagedBotChatFile {
  readonly chatId: string;
  readonly type: string;
  /** Null until it is sent. */
  readonly messageId: string | null;
}

interface FileRow { id: string; chat_id: string; name: string; type: string; size: number; message_id: string | null }

export function insertManagedBotChatFile(file: Omit<ManagedBotChatFileRecord, 'messageId'>, owner: Pick<ManagedBotPrincipal, 'kind' | 'id'>, nowMs: number): void {
  database().prepare('INSERT INTO managed_bot_chat_files (id, chat_id, owner_kind, owner_id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(file.id, file.chatId, owner.kind, owner.id, file.name, file.type, file.size, nowMs);
}

export function getManagedBotChatFile(id: string): ManagedBotChatFileRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_chat_files WHERE id = ?').get<FileRow>(id);
  return row ? { id: row.id, chatId: row.chat_id, name: row.name, type: row.type, size: row.size, messageId: row.message_id } : null;
}

/** Puts loose files of `owner` into the message `messageId`. All or none; false when one of them is not theirs or went already. Call it in a transaction. */
export function claimManagedBotChatFiles(ids: readonly string[], chatId: string, owner: Pick<ManagedBotPrincipal, 'kind' | 'id'>, messageId: string): boolean {
  const db = database();
  const claim = db.prepare('UPDATE managed_bot_chat_files SET message_id = ? WHERE id = ? AND chat_id = ? AND owner_kind = ? AND owner_id = ? AND message_id IS NULL');
  const claimed = ids.filter((id) => claim.run(messageId, id, chatId, owner.kind, owner.id).changes === 1);
  if (claimed.length === ids.length) return true;
  db.prepare('UPDATE managed_bot_chat_files SET message_id = NULL WHERE message_id = ?').run(messageId);
  return false;
}

/** Forgets one file, when it is in no message. */
export function dropManagedBotChatFile(id: string): boolean {
  return database().prepare('DELETE FROM managed_bot_chat_files WHERE id = ? AND message_id IS NULL').run(id).changes === 1;
}

/** Forgets the files nobody sent before `beforeMs`, and says which. Those in `needed` stay. */
export function dropLooseManagedBotChatFiles(beforeMs: number, needed: readonly string[]): { id: string; chatId: string }[] {
  return database().prepare('DELETE FROM managed_bot_chat_files WHERE message_id IS NULL AND created_at < ? AND id NOT IN (SELECT value FROM json_each(?)) RETURNING id, chat_id').all<{ id: string; chat_id: string }>(beforeMs, JSON.stringify(needed))
    .map(({ id, chat_id }) => ({ id, chatId: chat_id }));
}

/** Another agent for this chat. A Home takes over what its bot has now. */
export function setManagedBotChatRuntime(chatId: string, runtime: ManagedBotRuntime): void {
  database().prepare('UPDATE managed_bot_chats SET harness = ?, model = ?, effort = ?, revision = revision + 1 WHERE id = ?').run(runtime.harness, runtime.model, runtime.effort, chatId);
}

/** After a `/clear` in the session, its next conversation is the one behind the chat. */
export function followManagedBotChat(chatId: string, from: string, to: string): void {
  database().prepare('UPDATE managed_bot_chats SET conversation = ? WHERE id = ? AND conversation = ?').run(to, chatId, from);
}

/** Renames, closes or opens a chat, when nobody changed it since `revision`. */
export function changeManagedBotChat(chatId: string, revision: number, change: { readonly title: string } | { readonly closedAtMs: number | null }): boolean {
  const [column, value] = 'title' in change ? ['title', change.title] : ['closed_at', change.closedAtMs];
  return database().prepare(`UPDATE managed_bot_chats SET ${column} = ?, revision = revision + 1 WHERE id = ? AND revision = ?`).run(value, chatId, revision).changes === 1;
}

/** This person has read the chat up to `seq`. It never goes back. */
export function markManagedBotChatRead(chatId: string, who: Pick<ManagedBotPrincipal, 'kind' | 'id'>, seq: number): void {
  const db = database();
  db.prepare('UPDATE managed_bot_chat_members SET read_seq = MAX(read_seq, ?) WHERE chat_id = ? AND kind = ? AND id = ?').run(Math.min(seq, lastSeq(db, chatId)), chatId, who.kind, who.id);
}
