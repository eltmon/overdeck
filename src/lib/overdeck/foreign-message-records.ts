/**
 * PAN-7881: messages of other people that wait for the owner, and answers the
 * owner wants to see first, in `overdeck.db` (`foreign_messages`).
 *
 * This is the only module that reads or writes these tables. `foreign_messages` holds the text of
 * other people, so nothing else may copy a row into a log, the ledger, the
 * push history, telemetry, search or a tool for agents.
 *
 * Status: `waiting` → `sending` (one approval claimed it) → `sent`. A failed
 * delivery goes back to `waiting` with `lastError`. `declined` (the owner, or
 * the writer left the list), `withdrawn` (the writer deleted it, or a newer
 * prepared message took its place) and `expired` end an entry that was not sent.
 *
 * Every change names the status and the revision it expects and counts only
 * when it changed one row, so two decisions never both win. `revision` goes up
 * when the text changes.
 *
 * `passed_on` (PAN-7966) names the files of an approved message that were passed on and those that were not. The
 * files themselves are deleted when an entry ends, so "Decided" needs a record of its own. The gate writes it at
 * the yes and the delivery writes it again when it knows more; the last write wins. For an answer with files
 * (PAN-8250) it is written after each file that arrived, so the next try sends only the others.
 *
 * `foreign_message_comments` (PAN-7937) names the tracker comments the messages came from, so a prompt can
 * leave out the words that were not approved. A refused comment has no entry. The row outlives its entry,
 * because a declined comment stays held back; it has no text and no name.
 *
 * `foreign_message_people` (PAN-8246) holds the people whose messages go on by themselves after a countdown. A
 * message that counts has its deadline in `auto_at`, an absolute time, and the length of its countdown in
 * `auto_seconds`. A claim by the countdown names the deadline it saw, and a press, a stop and a second dashboard
 * all change it, so only one of them wins. `auto_off` keeps a message out of the countdown: `owner` when the
 * owner stopped it, `failed` when a delivery may have arrived. `auto_told` is 1 while the last text to the writer
 * says that the message goes on by itself. After a press `auto_seconds` is null, so a sent message that still has
 * it went on by its countdown.
 *
 * `foreign_message_recipients` (PAN-8410) holds the people for whom messages of Overdeck go out by themselves: one
 * person in one place, with the members of the place at that moment. Such a message counts in the same columns.
 * `auto_person` names its person for the limit of an hour. `auto_off` can also be `limit`, and `look` when the last look
 * before the claim refused it, so that nothing was sent. `auto_told` of an answer is 1 while its thread has not heard
 * yet that it waits.
 *
 * `foreign_message_askers` (PAN-8477) holds the people who may ask for work: one person in one tie of a chat place and a
 * conversation (`chat-ties.ts`). A new tie of the same place has a new id, so the yes never goes over to it.
 *
 * The tables are created here, idempotently, the first time each database handle
 * is used (the `agent-question-records.ts` pattern).
 */
import type { ChatFileWhy, MessageTarget, ToApproveKind, ToApprovePrepared, ToApproveStatus, ToApproveThread } from '@overdeck/contracts';

import type { SqliteBindValue, SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase, runSchemaTopUp } from './infra.js';

export interface ForeignMessageContext {
  /** The owner's name as the service gives it, for the texts to the writer. */
  readonly ownerName: string | null;
  readonly quoted: string | null;
  /** As in `ToApproveEntry`: absent when the message quotes no chat message. */
  readonly quotedWriter?: string | null;
  readonly quoteMissing?: true;
  /** For an answer: something else spoke in the turn that wrote it. */
  readonly mixed?: true;
  readonly thread: ToApproveThread | null;
  readonly files: number;
  /**
   * For an answer that has files of its own (PAN-8250): the key of their set in `chat-files.ts`, every name of it, and
   * the names of the files that were kept for the answer. `sources` says where each kept one was on this computer, and
   * what was in it when it was copied (PAN-8410).
   */
  readonly answerFiles?: {
    readonly key: string;
    readonly names: readonly string[];
    readonly kept: readonly string[];
    readonly sources?: readonly { readonly name: string; readonly path: string; readonly sha256: string }[];
  };
  /** For a message that a conversation prepared by itself (PAN-8348). One waits for each tie. */
  readonly prepared?: ToApprovePrepared & { readonly tieId: string };
  /**
   * An answer with files, or a prepared message (PAN-8410): whom it is for, null when that is not certain, and whether a
   * secret was found in it. Absent on one from before that, which always waits.
   */
  readonly outgoing?: { readonly person: { readonly id: string; readonly name: string | null } | null; readonly secret?: true };
  /**
   * A message of Overdeck that goes out at once (PAN-8465) and is no card: the conversation that wrote it, and the chat
   * message that it answers, null for one that the conversation prepared.
   */
  readonly atOnce?: { readonly conversation: string; readonly messageId: string | null };
}

/** The event of an answer that waits with its files; `messageId` is the chat message it answers. */
export const answerWithFilesKey = (messageId: string): string => `answer:files:${messageId}`;

export interface ForeignMessageFiles {
  readonly kept: readonly string[];
  readonly left: readonly { readonly name: string; readonly why: ChatFileWhy }[];
}

export interface NewForeignMessage {
  readonly id: string;
  /** One event makes one entry, however often it is delivered. */
  readonly eventKey: string;
  readonly kind: ToApproveKind;
  /** For an answer: the entry of the message it answers. */
  readonly parentId: string | null;
  readonly door: string;
  /** What the door needs to hand the message on: plain data. */
  readonly payload: unknown;
  readonly writerId: string;
  readonly writerName: string | null;
  readonly placeKey: string;
  readonly placeLabel: string;
  readonly threadKey: string;
  readonly target: MessageTarget;
  readonly text: string;
  readonly context: ForeignMessageContext;
  readonly answerFirst: boolean;
  readonly arrivedAtMs: number;
}

export interface ForeignMessageRecord extends NewForeignMessage {
  readonly status: ToApproveStatus;
  readonly revision: number;
  readonly repeats: number;
  readonly editedText: string | null;
  readonly reason: string | null;
  readonly claimedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly lastError: string | null;
  readonly passedOn: ForeignMessageFiles | null;
  /** The deadline of its countdown. */
  readonly autoAtMs: number | null;
  /** How long that countdown is in all. */
  readonly autoSeconds: number | null;
  readonly autoOff: AutoOff | null;
  readonly autoTold: boolean;
}

/** Why no countdown takes an entry. `limit` and `look` are only for an outgoing one. */
export type AutoOff = 'owner' | 'failed' | 'limit' | 'look';

/** One account of one writer at one door whose messages go on by themselves. */
export interface ForeignMessagePerson {
  readonly id: string;
  readonly door: string;
  readonly account: string;
  readonly writerId: string;
  readonly writerName: string | null;
  readonly seconds: number;
  readonly sinceMs: number;
}

/** One person in one place for whom messages of Overdeck go out by themselves (PAN-8410). */
export interface ForeignMessageRecipient {
  readonly id: string;
  readonly door: string;
  readonly account: string;
  readonly placeKey: string;
  readonly placeLabel: string;
  readonly personId: string;
  readonly personName: string | null;
  readonly seconds: number;
  readonly sinceMs: number;
  /** The ids of everybody in the place when it was switched on; null where the service does not tell who is from outside. */
  readonly members: readonly string[] | null;
}

/** One person who may ask for work in the chat place of one tie (PAN-8477). */
export interface ForeignMessageAsker {
  readonly id: string;
  readonly tieId: string;
  readonly door: string;
  readonly account: string;
  readonly placeKey: string;
  readonly placeLabel: string;
  readonly personId: string;
  readonly personName: string | null;
  readonly sinceMs: number;
}

/** A comment in a tracker. `trackerCommentRef` makes it, so both sides of the table use one key. */
export interface ForeignCommentRef {
  readonly key: string;
  readonly issueId: string;
}

/** `held`: not approved. `forgotten`: approved, but the entry with the approved words was deleted. */
export type ForeignCommentState = { readonly kind: 'held' } | { readonly kind: 'approved'; readonly text: string } | { readonly kind: 'forgotten' };

interface CommentRow {
  comment_key: string;
  was_approved: number;
  status: ToApproveStatus | null;
  words: string | null;
}

interface Row {
  id: string;
  event_key: string;
  kind: ToApproveKind;
  parent_id: string | null;
  door: string;
  payload: string;
  writer_id: string;
  writer_name: string | null;
  place_key: string;
  place_label: string;
  thread_key: string;
  target: string;
  text: string;
  context: string | null;
  edited_text: string | null;
  reason: string | null;
  answer_first: number;
  status: ToApproveStatus;
  revision: number;
  repeats: number;
  arrived_at: number;
  claimed_at: number | null;
  ended_at: number | null;
  last_error: string | null;
  passed_on: string | null;
  auto_at: number | null;
  auto_seconds: number | null;
  auto_off: AutoOff | null;
  auto_told: number;
}

interface PersonRow {
  id: string;
  door: string;
  account: string;
  writer_id: string;
  writer_name: string | null;
  seconds: number;
  since: number;
}

interface RecipientRow {
  id: string;
  door: string;
  account: string;
  place_key: string;
  place_label: string;
  person_id: string;
  person_name: string | null;
  seconds: number;
  since: number;
  members: string | null;
}

interface AskerRow {
  id: string;
  tie_id: string;
  door: string;
  account: string;
  place_key: string;
  place_label: string;
  person_id: string;
  person_name: string | null;
  since: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `foreign_messages` (`id` text PRIMARY KEY NOT NULL, `event_key` text NOT NULL UNIQUE, `kind` text NOT NULL, `parent_id` text, `door` text NOT NULL, `payload` text NOT NULL, `writer_id` text NOT NULL, `writer_name` text, `place_key` text NOT NULL, `place_label` text NOT NULL, `thread_key` text NOT NULL, `target` text NOT NULL, `text` text NOT NULL, `context` text, `edited_text` text, `reason` text, `answer_first` integer NOT NULL, `status` text NOT NULL, `revision` integer NOT NULL, `repeats` integer NOT NULL, `arrived_at` integer NOT NULL, `claimed_at` integer, `ended_at` integer, `last_error` text, `passed_on` text, `auto_at` integer, `auto_seconds` integer, `auto_off` text, `auto_told` integer NOT NULL DEFAULT 0, `auto_person` text)',
  'CREATE INDEX IF NOT EXISTS `foreign_messages_status` ON `foreign_messages` (`status`, `arrived_at`)',
  'CREATE TABLE IF NOT EXISTS `foreign_message_settings` (`key` text PRIMARY KEY NOT NULL, `value` text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `foreign_message_comments` (`comment_key` text PRIMARY KEY NOT NULL, `issue_id` text NOT NULL, `entry_id` text, `was_approved` integer NOT NULL DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS `foreign_message_comments_issue` ON `foreign_message_comments` (`issue_id`)',
  'CREATE TABLE IF NOT EXISTS `foreign_message_people` (`id` text PRIMARY KEY NOT NULL, `door` text NOT NULL, `account` text NOT NULL, `writer_id` text NOT NULL, `writer_name` text, `seconds` integer NOT NULL, `since` integer NOT NULL, UNIQUE (`door`, `account`, `writer_id`))',
  'CREATE TABLE IF NOT EXISTS `foreign_message_recipients` (`id` text PRIMARY KEY NOT NULL, `door` text NOT NULL, `account` text NOT NULL, `place_key` text NOT NULL, `place_label` text NOT NULL, `person_id` text NOT NULL, `person_name` text, `seconds` integer NOT NULL, `since` integer NOT NULL, `members` text, UNIQUE (`door`, `account`, `place_key`, `person_id`))',
  'CREATE TABLE IF NOT EXISTS `foreign_message_askers` (`id` text PRIMARY KEY NOT NULL, `tie_id` text NOT NULL, `door` text NOT NULL, `account` text NOT NULL, `place_key` text NOT NULL, `place_label` text NOT NULL, `person_id` text NOT NULL, `person_name` text, `since` integer NOT NULL, UNIQUE (`tie_id`, `person_id`))',
].join(';\n');

/** The columns that came after PAN-7881, for a table from before them. */
const LATER_COLUMNS: readonly (readonly [name: string, type: string])[] = [
  ['passed_on', 'text'],
  ['auto_at', 'integer'],
  ['auto_seconds', 'integer'],
  ['auto_off', 'text'],
  ['auto_told', 'integer NOT NULL DEFAULT 0'],
  ['auto_person', 'text'],
];

const LIVE = "('waiting', 'sending')";
const NO_CONTEXT: ForeignMessageContext = { ownerName: null, quoted: null, thread: null, files: 0 };

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    // Another process can add a column first, which the top-up allows.
    const columns = db.prepare('PRAGMA table_info(`foreign_messages`)').all<{ name: string }>();
    for (const [name, type] of LATER_COLUMNS) {
      if (columns.some((column) => column.name === name)) continue;
      runSchemaTopUp(db, `ALTER TABLE \`foreign_messages\` ADD COLUMN \`${name}\` ${type}`);
      // What was not delivered before there was a countdown needs the owner too.
      if (name === 'auto_off') runSchemaTopUp(db, "UPDATE `foreign_messages` SET `auto_off` = 'failed' WHERE `status` = 'waiting' AND `last_error` IS NOT NULL");
    }
    tableReady.add(db);
  }
  return db;
}

function fromRow(row: Row): ForeignMessageRecord {
  return {
    id: row.id,
    eventKey: row.event_key,
    kind: row.kind,
    parentId: row.parent_id,
    door: row.door,
    payload: JSON.parse(row.payload) as unknown,
    writerId: row.writer_id,
    writerName: row.writer_name,
    placeKey: row.place_key,
    placeLabel: row.place_label,
    threadKey: row.thread_key,
    target: JSON.parse(row.target) as MessageTarget,
    text: row.text,
    context: row.context === null ? NO_CONTEXT : JSON.parse(row.context) as ForeignMessageContext,
    editedText: row.edited_text,
    reason: row.reason,
    answerFirst: row.answer_first === 1,
    status: row.status,
    revision: row.revision,
    repeats: row.repeats,
    arrivedAtMs: row.arrived_at,
    claimedAtMs: row.claimed_at,
    endedAtMs: row.ended_at,
    lastError: row.last_error,
    passedOn: row.passed_on === null ? null : JSON.parse(row.passed_on) as ForeignMessageFiles,
    autoAtMs: row.auto_at,
    autoSeconds: row.auto_seconds,
    autoOff: row.auto_off,
    autoTold: row.auto_told === 1,
  };
}

const rows = (sql: string, ...values: SqliteBindValue[]): ForeignMessageRecord[] => database().prepare(sql).all<Row>(...values).map(fromRow);

/** Throws when the event already has an entry. */
export function insertForeignMessage(message: NewForeignMessage): void {
  database().prepare(`
    INSERT INTO foreign_messages (
      id, event_key, kind, parent_id, door, payload, writer_id, writer_name, place_key, place_label,
      thread_key, target, text, context, answer_first, status, revision, repeats, arrived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', 1, 1, ?)
  `).run(
    message.id,
    message.eventKey,
    message.kind,
    message.parentId,
    message.door,
    JSON.stringify(message.payload),
    message.writerId,
    message.writerName,
    message.placeKey,
    message.placeLabel,
    message.threadKey,
    JSON.stringify(message.target),
    message.text,
    JSON.stringify(message.context),
    message.answerFirst ? 1 : 0,
    message.arrivedAtMs,
  );
}

/** Keeps the message only while `holds` says yes, in one step with the question. Throws when the event already has an entry. */
export function insertForeignMessageWhile(message: NewForeignMessage, holds: () => boolean): boolean {
  return database().transaction(() => {
    if (!holds()) return false;
    insertForeignMessage(message);
    return true;
  })();
}

export function getForeignMessage(id: string): ForeignMessageRecord | null {
  return rows('SELECT * FROM foreign_messages WHERE id = ?', id)[0] ?? null;
}

/** How far a message is, without its text: a job made from it may start only after the owner let it through (PAN-8187). */
export function foreignMessageStatus(id: string): ToApproveStatus | null {
  return database().prepare('SELECT status FROM foreign_messages WHERE id = ?').get<{ status: ToApproveStatus }>(id)?.status ?? null;
}

/** The words the owner let through, or null while they wait or when they were not let through (PAN-8187). */
export function foreignMessageWords(id: string): string | null {
  return database().prepare("SELECT COALESCE(edited_text, text) AS words FROM foreign_messages WHERE id = ? AND status IN ('sending', 'sent')").get<{ words: string }>(id)?.words ?? null;
}

export function getForeignMessageByEvent(eventKey: string): ForeignMessageRecord | null {
  return rows('SELECT * FROM foreign_messages WHERE event_key = ?', eventKey)[0] ?? null;
}

/** The prepared message of this tie that has not ended (PAN-8348). */
export function livePreparedMessage(tieId: string): ForeignMessageRecord | null {
  return rows(`SELECT * FROM foreign_messages WHERE kind = 'answer' AND status IN ${LIVE} AND json_extract(context, '$.prepared.tieId') = ? AND json_extract(context, '$.atOnce') IS NULL`, tieId)[0] ?? null;
}

/**
 * Keeps a prepared message in the place of `before`. False, and nothing is kept, when `before` does not wait any more as
 * it was. It keeps what stopped the countdown of `before`, or a conversation could undo a stop by preparing its message
 * again. Not `look`: nothing was sent then, and this one may be the correction.
 */
export function insertPreparedMessage(message: NewForeignMessage, before: ForeignMessageRecord | null, nowMs: number): boolean {
  return database().transaction(() => {
    if (before !== null && !endForeignMessage(before.id, before.revision, 'waiting', { status: 'withdrawn', nowMs })) return false;
    insertForeignMessage(message);
    if (before !== null) {
      database().prepare("UPDATE foreign_messages SET auto_off = (SELECT NULLIF(auto_off, 'look') FROM foreign_messages WHERE id = ?) WHERE id = ?").run(before.id, message.id);
    }
    return true;
  })();
}

/** Everything that has not ended, oldest first. */
export function listLiveForeignMessages(): ForeignMessageRecord[] {
  return rows(`SELECT * FROM foreign_messages WHERE status IN ${LIVE} ORDER BY arrived_at, id`);
}

/** The last ones that ended, newest first. Without those that went out at once, which nobody decided. */
export function listEndedForeignMessages(limit: number): ForeignMessageRecord[] {
  return rows(`SELECT * FROM foreign_messages WHERE status NOT IN ${LIVE} AND json_extract(context, '$.atOnce') IS NULL ORDER BY ended_at DESC, id LIMIT ?`, limit);
}

/** How many messages of one conversation went out at once since `sinceMs`, or are being sent (PAN-8465). */
export function countAtOnceMessages(conversation: string, sinceMs: number): number {
  return database().prepare(`
    SELECT COUNT(*) AS n FROM foreign_messages WHERE json_extract(context, '$.atOnce.conversation') = ?
      AND (status = 'sending' OR (status = 'sent' AND ended_at > ?))
  `).get<{ n: number }>(conversation, sinceMs)?.n ?? 0;
}

/** Everything of one writer at one door, as it arrived (PAN-7885). */
export function listForeignMessagesOfWriter(door: string, writerId: string): ForeignMessageRecord[] {
  return rows('SELECT * FROM foreign_messages WHERE door = ? AND writer_id = ? ORDER BY arrived_at, id', door, writerId);
}

export function listForeignMessagesWaitingSince(beforeMs: number): ForeignMessageRecord[] {
  return rows("SELECT * FROM foreign_messages WHERE status = 'waiting' AND arrived_at <= ? ORDER BY arrived_at, id", beforeMs);
}

/** How many messages have not ended, of everybody and of one writer. Answers do not count. */
export function countLiveForeignMessages(door: string, writerId: string): { all: number; writer: number } {
  const count = database().prepare(`SELECT COUNT(*) AS n FROM foreign_messages WHERE kind = 'message' AND status IN ${LIVE}`).get<{ n: number }>();
  const own = database().prepare(`SELECT COUNT(*) AS n FROM foreign_messages WHERE kind = 'message' AND status IN ${LIVE} AND door = ? AND writer_id = ?`)
    .get<{ n: number }>(door, writerId);
  return { all: count?.n ?? 0, writer: own?.n ?? 0 };
}

/**
 * Raises `repeats` of the waiting entry with the same text by the same writer in the same thread; its id, or null
 * when there is none. The quoted message and its writer have to be the same too. An entry with files (PAN-7891), or
 * with a quote that could not be read (PAN-8023), is another message, whatever its text.
 */
export function repeatForeignMessage(same: Pick<NewForeignMessage, 'door' | 'writerId' | 'threadKey' | 'text'> & { readonly quoted: string | null; readonly quotedWriter?: string | null }): string | null {
  const [known] = rows(
    "SELECT * FROM foreign_messages WHERE kind = 'message' AND status = 'waiting' AND door = ? AND writer_id = ? AND thread_key = ? AND text = ? AND json_extract(context, '$.quoted') IS ? AND json_extract(context, '$.quotedWriter') IS ? AND json_type(context, '$.quoteMissing') IS NULL AND COALESCE(json_extract(context, '$.files'), 0) = 0 ORDER BY arrived_at LIMIT 1",
    same.door, same.writerId, same.threadKey, same.text, same.quoted, same.quotedWriter ?? null,
  );
  if (known === undefined) return null;
  const { changes } = database().prepare("UPDATE foreign_messages SET repeats = repeats + 1 WHERE id = ? AND status = 'waiting' AND revision = ?").run(known.id, known.revision);
  return changes === 1 ? known.id : null;
}

/**
 * Takes a waiting entry for one delivery. False when it was decided, or its text changed, meanwhile. A countdown names
 * its deadline in `automaticAtMs`, and gets the entry only while that deadline still stands.
 */
export function claimForeignMessage(
  id: string,
  revision: number,
  claim: { editedText: string | null; answerFirst: boolean; nowMs: number; automaticAtMs?: number },
): boolean {
  const values = [claim.editedText, claim.answerFirst ? 1 : 0, claim.nowMs, id, revision];
  const set = "UPDATE foreign_messages SET status = 'sending', edited_text = ?, answer_first = ?, claimed_at = ?, last_error = NULL";
  const where = "WHERE id = ? AND status = 'waiting' AND revision = ?";
  return (claim.automaticAtMs === undefined
    ? database().prepare(`${set}, auto_at = NULL, auto_seconds = NULL ${where}`).run(...values)
    : database().prepare(`${set} ${where} AND auto_at = ? AND auto_off IS NULL`).run(...values, claim.automaticAtMs)
  ).changes === 1;
}

/**
 * A claimed entry was not sent: it waits again and says why. The edit is dropped, so only a text the owner sees can go,
 * and no countdown sends it, because it may have arrived.
 */
export function reopenForeignMessage(id: string, revision: number, error: string): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET status = 'waiting', edited_text = NULL, claimed_at = NULL, last_error = ?, auto_at = NULL, auto_off = 'failed' WHERE id = ? AND status = 'sending' AND revision = ?",
  ).run(error, id, revision).changes === 1;
}

/** The writer changed the message: a claimed entry waits again with the new text and a higher revision, and counts from the start. */
export function replaceForeignMessageText(id: string, revision: number, text: string, note: string): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET status = 'waiting', text = ?, edited_text = NULL, claimed_at = NULL, last_error = ?, auto_at = NULL, auto_seconds = NULL, revision = revision + 1 WHERE id = ? AND status = 'sending' AND revision = ?",
  ).run(text, note, id, revision).changes === 1;
}

/** Ends an entry that is in `from`. */
export function endForeignMessage(
  id: string,
  revision: number,
  from: 'waiting' | 'sending',
  end: { status: Exclude<ToApproveStatus, 'waiting' | 'sending'>; reason?: string | null; nowMs: number },
): boolean {
  return database().prepare(
    'UPDATE foreign_messages SET status = ?, reason = ?, ended_at = ?, last_error = NULL WHERE id = ? AND status = ? AND revision = ?',
  ).run(end.status, end.reason ?? null, end.nowMs, id, from, revision).changes === 1;
}

/**
 * A sent entry whose delivery failed afterwards (PAN-8439): `reason` is what its writer and the owner read. `ended_at`
 * moves too, so it is the last one that ended. False: no sent entry has this event key.
 */
export function failSentForeignMessage(eventKey: string, reason: string, nowMs: number): boolean {
  return database().prepare("UPDATE foreign_messages SET reason = ?, ended_at = ? WHERE event_key = ? AND status = 'sent'")
    .run(reason, nowMs, eventKey).changes === 1;
}

/**
 * Ends an entry of an account that was disconnected, also one that is being sent, and deletes what its writer sent: the words, the
 * message as the service brought it, and what stood around it. Who wrote, where and when stays. False: it ended meanwhile.
 */
export function purgeForeignMessage(id: string, nowMs: number): boolean {
  return database().prepare(`
    UPDATE foreign_messages SET status = 'disconnected', text = '', edited_text = NULL, payload = '{}', context = NULL, passed_on = NULL, last_error = NULL, auto_at = NULL, auto_seconds = NULL, auto_person = NULL, ended_at = ?, revision = revision + 1
    WHERE id = ? AND status IN ${LIVE}
  `).run(nowMs, id).changes === 1;
}

/** What became of the files, whatever the status of the entry is. One whose account was disconnected keeps no names. */
export function setForeignMessageFiles(id: string, files: ForeignMessageFiles): void {
  database().prepare("UPDATE foreign_messages SET passed_on = ? WHERE id = ? AND status <> 'disconnected'").run(JSON.stringify(files), id);
}

/**
 * Reopens the entries left in `sending` by a dashboard that stopped during a
 * delivery: claimed before `beforeMs` and not in `except`. Nobody knows
 * whether the message arrived, so they wait again and say so.
 */
export function reopenInterruptedForeignMessages(beforeMs: number, except: ReadonlySet<string>, error: string): number {
  const cut = rows("SELECT * FROM foreign_messages WHERE status = 'sending' AND claimed_at < ?", beforeMs);
  return cut.filter(({ id, revision }) => !except.has(id) && reopenForeignMessage(id, revision, error)).length;
}

/** Deletes the entries that ended before `beforeMs`, with their texts. Their comments keep whether they were approved. */
export function deleteForeignMessagesEndedBefore(beforeMs: number): number {
  const db = database();
  return db.transaction(() => {
    db.prepare("UPDATE foreign_message_comments SET was_approved = 1 WHERE entry_id IN (SELECT id FROM foreign_messages WHERE status = 'sent' AND ended_at < ?)").run(beforeMs);
    return db.prepare(`DELETE FROM foreign_messages WHERE status NOT IN ${LIVE} AND ended_at < ?`).run(beforeMs).changes;
  })();
}

/** Remembers the comments of an entry, or of a refused message (null). Only a comment without an entry can still get one. */
export function keepForeignComments(refs: readonly ForeignCommentRef[], entryId: string | null): void {
  if (refs.length === 0) return;
  const keep = database().prepare(`
    INSERT INTO foreign_message_comments (comment_key, issue_id, entry_id) VALUES (?, ?, ?)
    ON CONFLICT(comment_key) DO UPDATE SET entry_id = excluded.entry_id WHERE entry_id IS NULL AND excluded.entry_id IS NOT NULL
  `);
  for (const { key, issueId } of refs) keep.run(key, issueId, entryId);
}

const COMMENT_ROWS = `
  SELECT c.comment_key, c.was_approved, m.status, COALESCE(m.edited_text, m.text) AS words
  FROM foreign_message_comments c LEFT JOIN foreign_messages m ON m.id = c.entry_id`;

/** An entry that is being sent counts as approved: what it starts builds its prompt before the entry is `sent`. */
function commentState({ was_approved, status, words }: CommentRow): ForeignCommentState {
  if (status === null) return { kind: was_approved === 1 ? 'forgotten' : 'held' };
  return (status === 'sent' || status === 'sending') && words !== null ? { kind: 'approved', text: words } : { kind: 'held' };
}

/** What may be shown of these comments. One that the gate does not know has no state. Throws when it cannot be read. */
export function foreignCommentStates(keys: readonly string[]): ReadonlyMap<string, ForeignCommentState> {
  const known = database().prepare(`${COMMENT_ROWS} WHERE c.comment_key IN (SELECT value FROM json_each(?))`).all<CommentRow>(JSON.stringify(keys));
  return new Map(known.map((row) => [row.comment_key, commentState(row)]));
}

/**
 * Whether a text with all comments of an issue has words that the gate took: `held` when one of them is not
 * approved. The own entry counts only when the owner changed its words.
 */
export function foreignWordsOn(issueId: string, ownEntryId: string | null): 'none' | 'approved' | 'held' {
  // With a null, `IS NOT ?` alone would skip the refused comments.
  const others = database().prepare(`${COMMENT_ROWS} WHERE c.issue_id = ? AND (? IS NULL OR c.entry_id IS NOT ? OR m.edited_text IS NOT NULL)`)
    .all<CommentRow>(issueId.toUpperCase(), ownEntryId, ownEntryId);
  if (others.length === 0) return 'none';
  return others.some((row) => commentState(row).kind === 'held') ? 'held' : 'approved';
}

export function getForeignMessageSetting(key: string): string | null {
  return database().prepare('SELECT value FROM foreign_message_settings WHERE key = ?').get<{ value: string }>(key)?.value ?? null;
}

export function setForeignMessageSetting(key: string, value: string): void {
  database().prepare('INSERT INTO foreign_message_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// ---- the countdown (PAN-8246) ----

const personFrom = (row: PersonRow): ForeignMessagePerson => ({
  id: row.id, door: row.door, account: row.account, writerId: row.writer_id, writerName: row.writer_name, seconds: row.seconds, sinceMs: row.since,
});

/** The people whose messages go on by themselves, the first one switched on first. */
export function listForeignMessagePeople(): ForeignMessagePerson[] {
  return database().prepare('SELECT * FROM foreign_message_people ORDER BY since, id').all<PersonRow>().map(personFrom);
}

/** False when this account of the writer has a rule already: then only its seconds and the name change. */
export function putForeignMessagePerson(person: ForeignMessagePerson): boolean {
  const db = database();
  return db.transaction(() => {
    const isKnown = db.prepare('UPDATE foreign_message_people SET seconds = ?, writer_name = ? WHERE door = ? AND account = ? AND writer_id = ?')
      .run(person.seconds, person.writerName, person.door, person.account, person.writerId).changes === 1;
    if (isKnown) return false;
    db.prepare('INSERT INTO foreign_message_people (id, door, account, writer_id, writer_name, seconds, since) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(person.id, person.door, person.account, person.writerId, person.writerName, person.seconds, person.sinceMs);
    return true;
  })();
}

/** False when there is no such person. */
export function setForeignMessagePersonSeconds(id: string, seconds: number): boolean {
  return database().prepare('UPDATE foreign_message_people SET seconds = ? WHERE id = ?').run(seconds, id).changes === 1;
}

/** False when there is no such person. */
export function deleteForeignMessagePerson(id: string): boolean {
  return database().prepare('DELETE FROM foreign_message_people WHERE id = ?').run(id).changes === 1;
}

/** The people for whom messages of Overdeck go out by themselves, the first one switched on first. */
export function listForeignMessageRecipients(): ForeignMessageRecipient[] {
  return database().prepare('SELECT * FROM foreign_message_recipients ORDER BY since, id').all<RecipientRow>().map((row) => ({
    id: row.id, door: row.door, account: row.account, placeKey: row.place_key, placeLabel: row.place_label, personId: row.person_id, personName: row.person_name,
    seconds: row.seconds, sinceMs: row.since, members: row.members === null ? null : JSON.parse(row.members) as string[],
  }));
}

/** False when there is a rule for this person in this place already: then only its seconds and the names change, and never the members. */
export function putForeignMessageRecipient({ id, door, account, placeKey, placeLabel, personId, personName, seconds, sinceMs, members }: ForeignMessageRecipient): boolean {
  const db = database();
  return db.transaction(() => {
    const isKnown = db.prepare('UPDATE foreign_message_recipients SET seconds = ?, place_label = ?, person_name = ? WHERE door = ? AND account = ? AND place_key = ? AND person_id = ?')
      .run(seconds, placeLabel, personName, door, account, placeKey, personId).changes === 1;
    if (isKnown) return false;
    db.prepare('INSERT INTO foreign_message_recipients (id, door, account, place_key, place_label, person_id, person_name, seconds, since, members) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, door, account, placeKey, placeLabel, personId, personName, seconds, sinceMs, members === null ? null : JSON.stringify(members));
    return true;
  })();
}

/** False when there is no such rule. */
export function setForeignMessageRecipientSeconds(id: string, seconds: number): boolean {
  return database().prepare('UPDATE foreign_message_recipients SET seconds = ? WHERE id = ?').run(seconds, id).changes === 1;
}

/** False when there is no such rule. */
export function deleteForeignMessageRecipient(id: string): boolean {
  return database().prepare('DELETE FROM foreign_message_recipients WHERE id = ?').run(id).changes === 1;
}

/** The people who may ask for work, the first one switched on first. */
export function listForeignMessageAskers(): ForeignMessageAsker[] {
  return database().prepare('SELECT * FROM foreign_message_askers ORDER BY since, id').all<AskerRow>().map((row) => ({
    id: row.id, tieId: row.tie_id, door: row.door, account: row.account, placeKey: row.place_key, placeLabel: row.place_label,
    personId: row.person_id, personName: row.person_name, sinceMs: row.since,
  }));
}

/** Gives the id of the row. For a person who may already ask in this tie only the names change. */
export function putForeignMessageAsker({ id, tieId, door, account, placeKey, placeLabel, personId, personName, sinceMs }: ForeignMessageAsker): string {
  return database().prepare(`
    INSERT INTO foreign_message_askers (id, tie_id, door, account, place_key, place_label, person_id, person_name, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tie_id, person_id) DO UPDATE SET place_label = excluded.place_label, person_name = excluded.person_name RETURNING id
  `).get<{ id: string }>(id, tieId, door, account, placeKey, placeLabel, personId, personName, sinceMs)!.id;
}

/** False when there is no such row. */
export function deleteForeignMessageAsker(id: string): boolean {
  return database().prepare('DELETE FROM foreign_message_askers WHERE id = ?').run(id).changes === 1;
}

/** How many messages for this person went out by themselves since then, or count or are being sent now. A press clears `auto_seconds`, so what the owner sends does not count. */
export function countAutomaticMessagesFor(person: string, sinceMs: number): number {
  return database().prepare(`
    SELECT COUNT(*) AS n FROM foreign_messages WHERE auto_person = ? AND auto_seconds IS NOT NULL
      AND (status = 'sending' OR (status = 'waiting' AND auto_at IS NOT NULL) OR (status = 'sent' AND ended_at > ?))
  `).get<{ n: number }>(person, sinceMs)?.n ?? 0;
}

/** Whether a countdown can start, runs, or has to be taken back at its writer. Asked every second. */
export function hasCountdownWork(): boolean {
  return database().prepare(`
    SELECT EXISTS (SELECT 1 FROM foreign_message_people)
        OR EXISTS (SELECT 1 FROM foreign_message_recipients)
        OR EXISTS (SELECT 1 FROM foreign_messages WHERE status = 'waiting' AND (auto_at IS NOT NULL OR auto_told = 1)) AS n
  `).get<{ n: number }>()?.n === 1;
}

/** False when the entry was decided, stopped or started meanwhile. `person`: of an outgoing message, whose thread hears nothing of it. */
export function startForeignCountdown(id: string, revision: number, { atMs, seconds, person = null }: { readonly atMs: number; readonly seconds: number; readonly person?: string | null }): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET auto_at = ?, auto_seconds = ?, auto_person = ?, auto_told = CASE WHEN kind = 'answer' THEN auto_told ELSE 1 END WHERE id = ? AND status = 'waiting' AND revision = ? AND auto_at IS NULL AND auto_off IS NULL",
  ).run(atMs, seconds, person, id, revision).changes === 1;
}

/** Too many messages went out for its person, so this one waits until the owner decides. */
export function limitForeignMessage(id: string, revision: number): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET auto_off = 'limit' WHERE id = ? AND status = 'waiting' AND revision = ? AND auto_at IS NULL AND auto_off IS NULL",
  ).run(id, revision).changes === 1;
}

/** The thread of this answer has to hear that it waits, as soon as no countdown will send it. */
export function oweForeignCountdownText(id: string): void {
  database().prepare("UPDATE foreign_messages SET auto_told = 1 WHERE id = ? AND status = 'waiting'").run(id);
}

/** Ends the countdown with this deadline. The entry can count again. */
export function clearForeignCountdown(id: string, atMs: number): boolean {
  return database().prepare("UPDATE foreign_messages SET auto_at = NULL, auto_seconds = NULL WHERE id = ? AND status = 'waiting' AND auto_at = ?").run(id, atMs).changes === 1;
}

/** The owner decides this entry alone. One whose delivery failed keeps that, because a new rule must not send it. */
export function holdForeignMessage(id: string, revision: number): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET auto_at = NULL, auto_seconds = NULL, auto_off = 'owner' WHERE id = ? AND status = 'waiting' AND revision = ? AND auto_off IS NULL",
  ).run(id, revision).changes === 1;
}

/** Takes back what `holdForeignMessage`, the limit and a last look did. One that may have arrived keeps waiting. */
export function releaseForeignMessage(id: string): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET last_error = CASE WHEN auto_off = 'look' THEN NULL ELSE last_error END, auto_off = NULL WHERE id = ? AND status = 'waiting' AND auto_off IN ('owner', 'limit', 'look')",
  ).run(id).changes === 1;
}

/** The countdown with this deadline could not send its entry, which waits for the owner now. It was not claimed, so nothing was sent. */
export function failForeignCountdown(id: string, atMs: number, error: string): boolean {
  return database().prepare(
    "UPDATE foreign_messages SET auto_at = NULL, auto_off = CASE WHEN kind = 'answer' THEN 'look' ELSE 'failed' END, last_error = ? WHERE id = ? AND status = 'waiting' AND auto_at = ?",
  ).run(error, id, atMs).changes === 1;
}

/** True once for each time the writer was told that the message goes on and it does not, or for an answer whose thread has not heard that it waits: they have to hear it. */
export function takeBackForeignCountdownText(id: string): boolean {
  return database().prepare("UPDATE foreign_messages SET auto_told = 0 WHERE id = ? AND status = 'waiting' AND auto_at IS NULL AND auto_told = 1").run(id).changes === 1;
}

export function setForeignMessageAnswerFirst(id: string, revision: number, answerFirst: boolean): boolean {
  return database().prepare("UPDATE foreign_messages SET answer_first = ? WHERE id = ? AND status = 'waiting' AND revision = ?").run(answerFirst ? 1 : 0, id, revision).changes === 1;
}
