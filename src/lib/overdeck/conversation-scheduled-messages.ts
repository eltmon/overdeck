/**
 * Door for scheduled conversation messages (PAN-4641 WI-4).
 *
 * The only module that reads or writes `conversation_scheduled_messages`. A
 * scheduled message is an operator message held on the server until its
 * `not_before` instant (a usage-limit reset plus grace), then delivered by the
 * scheduled-messages tick. Rows of one conversation are acted on strictly in
 * `id` order: only the head row (lowest id not yet delivered) ever moves.
 *
 * Status lifecycle: `pending` → `sending` (atomic claim) → `sent` (pasted) →
 * `delivered` (outcome confirmed). A `sent` row that hits the limit again is
 * re-armed back to `pending`. By default `failed` and `unknown` hold the later
 * rows until the operator cancels them, so the order stays. `unknown` is not
 * pasted again by itself, because the first paste may have arrived.
 */

import { harnessSupportsScheduledMessages } from '@overdeck/contracts';

import { getOverdeckDatabase } from './infra.js';
import { getConversationByName, type LegacyConversation } from './conversations.js';
import { isVaultBrowseConversation } from './conversation-vault-rows.js';
import type { ConversationLimitState } from './conversation-provider-error.js';

export const MAX_SCHEDULED_PER_CONVERSATION = 20;
export const MAX_SCHEDULED_ATTEMPTS = 24;
export const RESET_GRACE_MS = 60_000;
export const UNKNOWN_RESET_RETRY_MS = 15 * 60_000;
export const MAX_SCHEDULED_TEXT_LENGTH = 50_000;
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60_000;

export type ScheduledMessageStatus = 'pending' | 'sending' | 'sent' | 'delivered' | 'failed' | 'unknown';
/** 'start' (PAN-8169): kept until its conversation can start. Only `kept-start.ts` moves such a row. */
export type ScheduledResetSource = 'quota-limits' | 'rollout-rate-limits' | 'message-text' | 'fallback' | 'start' | null;

export interface ScheduledMessage {
  id: number;
  conversationName: string;
  text: string;
  status: ScheduledMessageStatus;
  notBefore: string;
  resetSource: ScheduledResetSource;
  limitWindow: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
}

export interface NotBeforeDecision {
  notBefore: number;
  resetSource: ScheduledResetSource;
  limitWindow: string | null;
}

/** FR-6. Pure. */
export function computeNotBefore(limit: ConversationLimitState | null, now: number): NotBeforeDecision {
  if (limit?.limited && limit.resetsAt) {
    return { notBefore: Date.parse(limit.resetsAt) + RESET_GRACE_MS, resetSource: limit.source, limitWindow: limit.window };
  }
  if (limit?.limited) {
    return { notBefore: now + UNKNOWN_RESET_RETRY_MS, resetSource: 'fallback', limitWindow: limit.window };
  }
  return { notBefore: now, resetSource: null, limitWindow: null };
}

type TextCheck =
  | { ok: true; text: string }
  | { ok: false; code: 'empty' | 'too-long' | 'command-not-schedulable'; error: string };

function checkScheduledText(text: unknown): TextCheck {
  if (typeof text !== 'string' || text.trim().length === 0) return { ok: false, code: 'empty', error: 'message is required' };
  if (text.length > MAX_SCHEDULED_TEXT_LENGTH) {
    return { ok: false, code: 'too-long', error: `message is too long (max ${MAX_SCHEDULED_TEXT_LENGTH})` };
  }
  if (/^\/pan(?:\s|$)/i.test(text.trim())) {
    return { ok: false, code: 'command-not-schedulable', error: '/pan commands cannot be scheduled' };
  }
  return { ok: true, text };
}

interface ScheduledRow {
  id: number;
  conversation_name: string;
  text: string;
  status: ScheduledMessageStatus;
  not_before: number;
  reset_source: ScheduledResetSource;
  limit_window: string | null;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  delivered_at: number | null;
}

const SELECT_ROW = `
  SELECT m.id, c.name AS conversation_name, m.text, m.status, m.not_before, m.reset_source, m.limit_window,
         m.attempts, m.last_error, m.created_at, m.updated_at, m.sent_at, m.delivered_at
  FROM conversation_scheduled_messages m
  JOIN conversations c ON c.id = m.conversation_id`;

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function rowToMessage(row: ScheduledRow): ScheduledMessage {
  return {
    id: row.id,
    conversationName: row.conversation_name,
    text: row.text,
    status: row.status,
    notBefore: new Date(row.not_before).toISOString(),
    resetSource: row.reset_source,
    limitWindow: row.limit_window,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    sentAt: isoOrNull(row.sent_at),
    deliveredAt: isoOrNull(row.delivered_at),
  };
}

function getScheduledMessage(id: number): ScheduledMessage | null {
  const row = getOverdeckDatabase().prepare(`${SELECT_ROW} WHERE m.id = ?`).get<ScheduledRow>(id);
  return row ? rowToMessage(row) : null;
}

export type ScheduleResult =
  | { status: 'scheduled'; message: ScheduledMessage; limit: ConversationLimitState | null }
  | { status: 'not-found' }
  | {
      status: 'invalid';
      code: 'empty' | 'too-long' | 'command-not-schedulable' | 'limit-detection-unsupported' | 'vault-browse-copy';
      error: string;
    }
  | { status: 'queue-full' };

function countUndelivered(name: string): number {
  return getOverdeckDatabase().prepare(`
    SELECT COUNT(*) AS count FROM conversation_scheduled_messages
    WHERE conversation_id = (SELECT id FROM conversations WHERE name = ?) AND status != 'delivered'
  `).get<{ count: number }>(name)?.count ?? 0;
}

export async function scheduleConversationMessage(
  name: string,
  text: unknown,
  // The reader is passed in: importing it here closes a cycle through conversation-reads.
  deps: { now?: () => number; readUsageLimit: (conv: LegacyConversation) => Promise<ConversationLimitState | null> },
): Promise<ScheduleResult> {
  const conv = getConversationByName(name);
  if (!conv) return { status: 'not-found' };
  if (isVaultBrowseConversation(conv)) {
    return { status: 'invalid', code: 'vault-browse-copy', error: 'a read-only vault copy cannot receive messages' };
  }
  if (!harnessSupportsScheduledMessages(conv.harness)) {
    return {
      status: 'invalid',
      code: 'limit-detection-unsupported',
      error: 'scheduling is supported only for Claude Code conversations',
    };
  }
  const checked = checkScheduledText(text);
  if (!checked.ok) return { status: 'invalid', code: checked.code, error: checked.error };

  const db = getOverdeckDatabase();
  if (countUndelivered(name) >= MAX_SCHEDULED_PER_CONVERSATION) return { status: 'queue-full' };

  const limit = await deps.readUsageLimit(conv);
  const now = (deps.now ?? Date.now)();
  const next = computeNotBefore(limit, now);
  const id = db.transaction((): number | null => {
    const conversation = db.prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(name);
    if (!conversation) return null;
    // Re-check under the transaction: the limit read above awaited.
    if (countUndelivered(name) >= MAX_SCHEDULED_PER_CONVERSATION) return -1;
    const result = db.prepare(`
      INSERT INTO conversation_scheduled_messages
        (conversation_id, text, status, not_before, reset_source, limit_window, attempts, created_at, updated_at)
      VALUES (?, ?, 'pending', ?, ?, ?, 0, ?, ?)
    `).run(conversation.id, checked.text, next.notBefore, next.resetSource, next.limitWindow, now, now);
    return Number(result.lastInsertRowid);
  })();
  if (id === null) return { status: 'not-found' };
  if (id === -1) return { status: 'queue-full' };
  return { status: 'scheduled', message: getScheduledMessage(id)!, limit };
}

/** A conversation's rows in queue (`id`) order; delivered rows only when asked. */
export function listScheduledMessages(name: string, opts: { includeDelivered?: boolean } = {}): ScheduledMessage[] {
  const filter = opts.includeDelivered ? '' : `AND m.status != 'delivered'`;
  return getOverdeckDatabase()
    .prepare(`${SELECT_ROW} WHERE c.name = ? ${filter} ORDER BY m.id`)
    .all<ScheduledRow>(name)
    .map(rowToMessage);
}

/**
 * For each conversation with rows that its page shows (PAN-7355): their count and the last update, as `<count>-<ms>`.
 * Every change of those rows changes it: an added, edited or re-armed row has a new time, and a removed one changes the
 * count. A `sent` row is already in the transcript, so it does not count, as in the route.
 */
export function scheduledMessageStamps(): Record<string, string> {
  const rows = getOverdeckDatabase()
    .prepare(`
      SELECT c.name AS name, COUNT(*) AS count, MAX(m.updated_at) AS updated
      FROM conversation_scheduled_messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.status IN ('pending', 'sending', 'failed', 'unknown')
      GROUP BY c.name
      ORDER BY c.name
    `)
    .all<{ name: string; count: number; updated: number }>();
  return Object.fromEntries(rows.map(({ name, count, updated }) => [name, `${count}-${updated}`]));
}

/** Names of unarchived conversations with a row in flight (`sending`/`sent`) or a due `pending` row. One that waits to start has no due work (PAN-8169). */
export function listConversationsWithDueWork(now: number): string[] {
  return getOverdeckDatabase()
    .prepare(`
      SELECT DISTINCT c.name AS name
      FROM conversation_scheduled_messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.archived_at IS NULL AND c.awaiting_start IS NULL
        AND (m.status IN ('sending', 'sent') OR (m.status = 'pending' AND m.not_before <= ?))
      ORDER BY c.name
    `)
    .all<{ name: string }>(now)
    .map((row) => row.name);
}

/** The lowest-id row of a conversation that is not delivered. */
export function headScheduledMessage(name: string): ScheduledMessage | null {
  const row = getOverdeckDatabase()
    .prepare(`${SELECT_ROW} WHERE c.name = ? AND m.status != 'delivered' ORDER BY m.id LIMIT 1`)
    .get<ScheduledRow>(name);
  return row ? rowToMessage(row) : null;
}

/** Atomic `pending → sending`; true only for the single caller that won the row. */
export function claimScheduledMessage(id: number, now: number): boolean {
  const result = getOverdeckDatabase()
    .prepare(`UPDATE conversation_scheduled_messages SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'pending'`)
    .run(now, id);
  return Number(result.changes) > 0;
}

export function markScheduledSent(id: number, now: number): void {
  getOverdeckDatabase()
    .prepare(`UPDATE conversation_scheduled_messages SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?`)
    .run(now, now, id);
}

export function markScheduledDelivered(id: number, now: number, lastError?: string): void {
  getOverdeckDatabase()
    .prepare(`
      UPDATE conversation_scheduled_messages
      SET status = 'delivered', delivered_at = ?, updated_at = ?, last_error = COALESCE(?, last_error)
      WHERE id = ?
    `)
    .run(now, now, lastError ?? null, id);
}

/** Back to `pending` without counting an attempt (delivery door 409, blocking menu). */
export function releaseScheduledToPending(id: number, now: number, lastError: string, notBefore?: number): void {
  getOverdeckDatabase()
    .prepare(`
      UPDATE conversation_scheduled_messages
      SET status = 'pending', last_error = ?, not_before = COALESCE(?, not_before), updated_at = ?
      WHERE id = ?
    `)
    .run(lastError, notBefore ?? null, now, id);
}

/**
 * Back to `pending` at a new `not_before` (the conversation is limited again).
 * A counted re-arm past MAX_SCHEDULED_ATTEMPTS fails the row instead.
 */
export function rearmScheduledMessage(id: number, now: number, next: NotBeforeDecision, opts: { countAttempt: boolean }): ScheduledMessage {
  const db = getOverdeckDatabase();
  db.transaction(() => {
    const row = db.prepare('SELECT attempts FROM conversation_scheduled_messages WHERE id = ?').get<{ attempts: number }>(id);
    if (!row) return;
    const attempts = row.attempts + (opts.countAttempt ? 1 : 0);
    if (attempts > MAX_SCHEDULED_ATTEMPTS) {
      db.prepare(`
        UPDATE conversation_scheduled_messages SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?
      `).run(`gave up after ${MAX_SCHEDULED_ATTEMPTS} attempts`, now, id);
      return;
    }
    db.prepare(`
      UPDATE conversation_scheduled_messages
      SET status = 'pending', not_before = ?, reset_source = ?, limit_window = ?, attempts = ?, sent_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(next.notBefore, next.resetSource, next.limitWindow, attempts, now, id);
  })();
  return getScheduledMessage(id)!;
}

export function failScheduledMessage(id: number, now: number, status: 'failed' | 'unknown', lastError: string): void {
  getOverdeckDatabase()
    .prepare(`UPDATE conversation_scheduled_messages SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`)
    .run(status, lastError, now, id);
}

/** D6: rows a crash left in `sending` become `unknown` (never re-pasted). `start` rows are settled by their own driver (PAN-8169). Returns the count. */
export function recoverInterruptedScheduledMessages(now: number): number {
  const result = getOverdeckDatabase()
    .prepare(`
      UPDATE conversation_scheduled_messages
      SET status = 'unknown', last_error = 'interrupted while sending', updated_at = ?
      WHERE status = 'sending' AND reset_source IS NOT 'start'
    `)
    .run(now);
  return Number(result.changes);
}

function findRow(name: string, id: number): ScheduledMessage | null {
  const row = getOverdeckDatabase()
    .prepare(`${SELECT_ROW} WHERE c.name = ? AND m.id = ?`)
    .get<ScheduledRow>(name, id);
  return row ? rowToMessage(row) : null;
}

export type EditScheduledResult =
  | { status: 'saved'; message: ScheduledMessage }
  | { status: 'not-found' }
  | { status: 'not-editable' }
  | { status: 'invalid'; error: string };

/** Replaces the text of a `pending` row only. */
export function editScheduledMessage(name: string, id: number, text: unknown, now: number): EditScheduledResult {
  const checked = checkScheduledText(text);
  if (!checked.ok) return { status: 'invalid', error: checked.error };
  const existing = findRow(name, id);
  if (!existing) return { status: 'not-found' };
  const result = getOverdeckDatabase()
    .prepare(`UPDATE conversation_scheduled_messages SET text = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
    .run(checked.text, now, id);
  if (Number(result.changes) === 0) return { status: 'not-editable' };
  return { status: 'saved', message: getScheduledMessage(id)! };
}

export type CancelScheduledResult = { status: 'removed' } | { status: 'not-found' } | { status: 'already-sent' };

/** Deletes a `pending`, `failed` or `unknown` row; a row already pasted cannot be cancelled. */
export function cancelScheduledMessage(name: string, id: number): CancelScheduledResult {
  const existing = findRow(name, id);
  if (!existing) return { status: 'not-found' };
  const result = getOverdeckDatabase()
    .prepare(`DELETE FROM conversation_scheduled_messages WHERE id = ? AND status IN ('pending', 'failed', 'unknown')`)
    .run(id);
  return Number(result.changes) > 0 ? { status: 'removed' } : { status: 'already-sent' };
}

/** Deletes delivered rows older than seven days. Returns the count. */
export function pruneDeliveredScheduledMessages(now: number): number {
  const result = getOverdeckDatabase()
    .prepare(`DELETE FROM conversation_scheduled_messages WHERE status = 'delivered' AND delivered_at < ?`)
    .run(now - DELIVERED_RETENTION_MS);
  return Number(result.changes);
}

// ── Messages kept until their conversation starts (PAN-8169) ─────────────────
// The SQL of `kept-start.ts`, which calls these inside its own transactions and
// decides which conversation and which attempt may write.

const START_ROWS = `conversation_id = (SELECT id FROM conversations WHERE name = ?) AND reset_source = 'start'`;

export type InsertStartMessageResult =
  | { status: 'kept'; message: ScheduledMessage }
  | { status: 'invalid'; code: 'empty' | 'too-long' | 'command-not-schedulable'; error: string }
  | { status: 'queue-full' };

/** Adds the first message of a new conversation as it is: the create door already checked it. */
export function insertFirstStartMessage(name: string, text: string, now: number, clientMessageId: string | null = null): ScheduledMessage {
  const result = getOverdeckDatabase().prepare(`
    INSERT INTO conversation_scheduled_messages
      (conversation_id, text, status, not_before, reset_source, limit_window, attempts, created_at, updated_at, client_message_id)
    VALUES ((SELECT id FROM conversations WHERE name = ?), ?, 'pending', ?, 'start', NULL, 0, ?, ?, ?)
  `).run(name, text, now, now, now, clientMessageId);
  return getScheduledMessage(Number(result.lastInsertRowid))!;
}

export function insertStartMessage(name: string, text: unknown, now: number, clientMessageId: string | null = null): InsertStartMessageResult {
  const checked = checkScheduledText(text);
  if (!checked.ok) return { status: 'invalid', code: checked.code, error: checked.error };
  if (countUndelivered(name) >= MAX_SCHEDULED_PER_CONVERSATION) return { status: 'queue-full' };
  return { status: 'kept', message: insertFirstStartMessage(name, checked.text, now, clientMessageId) };
}

/** The message a page already sent under this id, whatever became of it since (PAN-8248). */
export function findByClientMessageId(name: string, clientMessageId: string): ScheduledMessage | null {
  const row = getOverdeckDatabase()
    .prepare(`${SELECT_ROW} WHERE c.name = ? AND m.client_message_id = ? ORDER BY m.id LIMIT 1`)
    .get<ScheduledRow>(name, clientMessageId);
  return row ? rowToMessage(row) : null;
}

/** The text of the first kept message as it is now, also when it is delivered. Null: there is none (PAN-8248). */
export function firstStartText(name: string): string | null {
  return getOverdeckDatabase()
    .prepare(`SELECT text FROM conversation_scheduled_messages WHERE ${START_ROWS} ORDER BY id LIMIT 1`)
    .get<{ text: string }>(name)?.text ?? null;
}

/** The `start` rows not delivered yet, in queue order. */
export function listStartMessages(name: string): ScheduledMessage[] {
  return listScheduledMessages(name).filter((message) => message.resetSource === 'start');
}

export function releaseStartMessages(name: string, now: number): void {
  getOverdeckDatabase()
    .prepare(`UPDATE conversation_scheduled_messages SET status = 'pending', updated_at = ? WHERE ${START_ROWS} AND status = 'sending'`)
    .run(now, name);
}

/** The claimed rows are delivered; the others become ordinary queued messages that are due now. Returns how many. */
export function finishStartMessages(name: string, now: number): number {
  const db = getOverdeckDatabase();
  db.prepare(`
    UPDATE conversation_scheduled_messages SET status = 'delivered', sent_at = ?, delivered_at = ?, updated_at = ?
    WHERE ${START_ROWS} AND status = 'sending'
  `).run(now, now, now, name);
  const rest = db.prepare(`
    UPDATE conversation_scheduled_messages SET reset_source = NULL, not_before = ?, updated_at = ?
    WHERE ${START_ROWS} AND status = 'pending'
  `).run(now, now, name);
  return Number(rest.changes);
}
