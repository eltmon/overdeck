/**
 * Door for message origins (PAN-7204): who sent each message Overdeck
 * delivered. The only module that reads or writes `message_origins`.
 *
 * A transcript does not name the sender: a `pan tell`, a timer and the
 * operator's own text look the same in it. So this fact is stored at the moment
 * of delivery and cannot be rebuilt, and the table is not part of any index
 * that may be dropped. A record is joined to its message by preview text and
 * time when the message is first read, and by message id from then on.
 */
import { userMessagePreview, type UserMessageKind } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getConversationByAgentId } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

const MATCH_BEFORE_MS = 24 * 60 * 60 * 1000;
const MATCH_AFTER_MS = 5_000;
const KEEP_UNMATCHED_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface MessageOriginRecord {
  origin: UserMessageKind;
  senderName: string | null;
  /** When Overdeck sent it; the harness can take it from its queue much later. */
  sentAtMs: number;
}

interface OriginRow {
  id: number;
  session: string;
  preview: string;
  origin: UserMessageKind;
  sender_name: string | null;
  sent_at: number;
  message_id: string | null;
}

let lastPrunedAt = 0;

/** A conversation's title (its name when it has none); any other id as it is. */
function senderNameOf(sender: string): string {
  const conversation = sender.startsWith('conv-') ? getConversationByAgentId(sender) : null;
  return conversation?.title || conversation?.name || sender;
}

/** Stores who sends `text` to `session`. Returns the record's id, or null when the text has no preview. */
export function recordMessageOrigin(input: {
  session: string;
  text: string;
  origin: UserMessageKind;
  /** The sender's id, when it has one. */
  sender: string | null;
  /** A fixed name for a sender that is no agent or conversation, such as `Review`. */
  senderName?: string;
  now?: number;
}): number | null {
  const preview = userMessagePreview(input.text);
  if (!preview) return null;
  const now = input.now ?? Date.now();
  if (now - lastPrunedAt >= PRUNE_EVERY_MS) {
    lastPrunedAt = now;
    pruneMessageOrigins(now);
  }
  const senderName = input.senderName ?? (input.sender ? senderNameOf(input.sender) : null);
  const result = getOverdeckDatabase()
    .prepare('INSERT INTO message_origins (session, preview, origin, sender, sender_name, sent_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.session, preview, input.origin, input.sender, senderName, now);
  return Number(result.lastInsertRowid);
}

/** When Overdeck began to record senders (ISO time), or null without a record. An older message has none. */
export function firstRecordedSenderAt(): string | null {
  const first = getOverdeckDatabase().prepare('SELECT sent_at FROM message_origins ORDER BY id LIMIT 1').get<{ sent_at: number }>();
  return first ? new Date(first.sent_at).toISOString() : null;
}

/** Whether a person sent a message to one of these sessions since `sinceMs`, that millisecond included (PAN-7712). */
export function hasTypedMessageSince(sessions: readonly string[], sinceMs: number): boolean {
  return getOverdeckDatabase()
    .prepare("SELECT 1 FROM message_origins WHERE session IN (SELECT value FROM json_each(?)) AND sent_at >= ? AND origin = 'typed' LIMIT 1")
    .get(JSON.stringify(sessions), sinceMs) !== undefined;
}

/** When Overdeck last sent this text to the session after `afterMs`; null when it did not (PAN-7651). */
export function lastSentAt(session: string, text: string, afterMs: number): number | null {
  return getOverdeckDatabase()
    .prepare('SELECT MAX(sent_at) AS at FROM message_origins WHERE session = ? AND preview = ? AND sent_at > ?')
    .get<{ at: number | null }>(session, userMessagePreview(text), afterMs)?.at ?? null;
}

/** Deletes the record of a delivery that did not happen. A matched record stays. */
export function forgetMessageOrigin(id: number): void {
  getOverdeckDatabase().prepare('DELETE FROM message_origins WHERE id = ? AND message_id IS NULL').run(id);
}

/** Deletes records whose message never appeared in a transcript for 30 days. The first one stays, for `firstRecordedSenderAt`. */
export function pruneMessageOrigins(now: number = Date.now()): void {
  getOverdeckDatabase()
    .prepare('DELETE FROM message_origins WHERE message_id IS NULL AND sent_at < ? AND id <> (SELECT MIN(id) FROM message_origins)')
    .run(now - KEEP_UNMATCHED_MS);
}

export interface MatchableMessage {
  id: string;
  text: string;
  createdAt: string;
}

/**
 * Records already joined to one of these messages. A fork keeps Claude's UUIDs
 * under a new session. Any other id may be a counter, which starts again in the
 * next transcript of the same session, so there the text must be the same too.
 */
function joinedRecords(db: SqliteDatabase, session: string, messages: readonly MatchableMessage[]): Map<string, OriginRow> {
  const rows = db
    .prepare('SELECT o.* FROM json_each(?) m CROSS JOIN message_origins o ON o.message_id = m.value ORDER BY o.id')
    .all<OriginRow>(JSON.stringify(messages.map((message) => message.id)));
  const texts = new Map(messages.map((message) => [message.id, message.text]));
  const joined = new Map<string, OriginRow>();
  for (const row of rows) {
    if (row.message_id === null) continue;
    const sameMessage = UUID.test(row.message_id)
      || (row.session === session && row.preview === userMessagePreview(texts.get(row.message_id) ?? ''));
    if (sameMessage) joined.set(row.message_id, row);
  }
  return joined;
}

/** The record each remaining message claims: the latest free one with its text, newest message first. */
function claimableRecords(db: SqliteDatabase, session: string, messages: readonly MatchableMessage[]): Map<string, OriginRow> {
  const wanted = messages
    .map((message) => ({ id: message.id, preview: userMessagePreview(message.text), at: Date.parse(message.createdAt) }))
    .filter((message) => message.preview !== '' && !Number.isNaN(message.at));
  const claims = new Map<string, OriginRow>();
  if (wanted.length === 0) return claims;

  const free = new Map<string, OriginRow[]>();
  const rows = db
    .prepare(`
      SELECT o.* FROM json_each(?) p
      CROSS JOIN message_origins o ON o.session = ? AND o.preview = p.value AND o.sent_at BETWEEN ? AND ?
      WHERE o.message_id IS NULL
      ORDER BY o.sent_at DESC, o.id DESC
    `)
    .all<OriginRow>(
      JSON.stringify([...new Set(wanted.map((message) => message.preview))]),
      session,
      wanted.reduce((least, message) => Math.min(least, message.at), Infinity) - MATCH_BEFORE_MS,
      wanted.reduce((most, message) => Math.max(most, message.at), -Infinity) + MATCH_AFTER_MS,
    );
  for (const row of rows) {
    const sameText = free.get(row.preview);
    if (sameText) sameText.push(row);
    else free.set(row.preview, [row]);
  }

  for (const message of wanted.reverse()) {
    const candidates = free.get(message.preview);
    const index = candidates?.findIndex((row) =>
      row.sent_at >= message.at - MATCH_BEFORE_MS && row.sent_at <= message.at + MATCH_AFTER_MS) ?? -1;
    if (candidates && index !== -1) claims.set(message.id, candidates.splice(index, 1)[0]!);
  }
  return claims;
}

/**
 * The stored origin of each of these messages, which are in timeline order. A
 * message without a record is not in the result.
 *
 * The browser reads the end of a conversation first, so the newest message
 * claims the latest record. An "oldest first" rule would give it the record of
 * an earlier message with the same text. One record names one message. Nothing
 * is written, and no write lock is taken, when there is nothing to claim.
 */
export function matchMessageOrigins(session: string, messages: readonly MatchableMessage[]): Map<string, MessageOriginRecord> {
  if (messages.length === 0) return new Map();
  const db = getOverdeckDatabase();
  const read = (): { joined: Map<string, OriginRow>; claims: Map<string, OriginRow> } => {
    const joined = joinedRecords(db, session, messages);
    return { joined, claims: claimableRecords(db, session, messages.filter((message) => !joined.has(message.id))) };
  };

  let { joined, claims } = read();
  if (claims.size > 0) {
    // Read again under the write lock, so that another process cannot claim the same record.
    ({ joined, claims } = db.transaction(() => {
      const current = read();
      const claim = db.prepare('UPDATE message_origins SET message_id = ? WHERE id = ?');
      for (const [messageId, row] of current.claims) claim.run(messageId, row.id);
      return current;
    })());
  }

  const result = new Map<string, MessageOriginRecord>();
  for (const [messageId, row] of [...joined, ...claims]) {
    result.set(messageId, { origin: row.origin, senderName: row.sender_name, sentAtMs: row.sent_at });
  }
  return result;
}
