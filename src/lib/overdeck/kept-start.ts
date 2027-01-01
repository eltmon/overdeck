/**
 * Messages kept until their conversation can start (PAN-8169).
 *
 * A new conversation is stored first and launched second. Until its first start
 * has delivered, `conversations.awaiting_start` says where it stands:
 *
 *   NULL       not waiting: it started, or it never waited
 *   waiting    nobody launches it now
 *   failed     the last try failed for good; only a person starts a new one
 *   <token>    the attempt with this random token launches and delivers now
 *
 * Its messages are `conversation_scheduled_messages` rows with `reset_source`
 * 'start'. Every write of an attempt names its token and also needs a row that
 * is neither stopped nor archived, so an attempt that a second server, a retry
 * or a stop replaced changes nothing. A claimed row stays `sending` when that
 * happens: whether it arrived is read from the transcript, never guessed.
 *
 * Each function is one synchronous transaction. This module sits above
 * `conversations.ts` and `conversation-scheduled-messages.ts`; neither imports it.
 */
import { randomUUID } from 'node:crypto';

import { markBeganInSimpleView } from './home-view.js';
import { getOverdeckDatabase } from './infra.js';
import {
  createConversation,
  getConversationByName,
  type CreateConversationOptions,
  type LegacyConversation,
} from './conversations.js';
import {
  claimScheduledMessage,
  findByClientMessageId,
  finishStartMessages,
  insertFirstStartMessage,
  insertStartMessage,
  listStartMessages,
  MAX_SCHEDULED_TEXT_LENGTH,
  releaseStartMessages,
  type InsertStartMessageResult,
  type ScheduledMessage,
} from './conversation-scheduled-messages.js';

/** The values of `awaiting_start` that are no attempt token. */
export const AWAITING_START_WAITING = 'waiting';
export const AWAITING_START_FAILED = 'failed';
const [WAITING, FAILED] = [AWAITING_START_WAITING, AWAITING_START_FAILED];

/** What joins the kept messages of one delivery. */
export const KEPT_MESSAGE_SEPARATOR = '\n\n';

/** The row of a conversation that no stop and no archive took out of the start. */
const LIVE_ROW = `name = ? AND status = 'active' AND archived_at IS NULL`;

function inTransaction<T>(run: () => T): T {
  return getOverdeckDatabase().transaction(run)();
}

/** Moves a live row from `from` to `to`; false when it was not in `from`. */
function moveAwaitingStart(name: string, from: string, to: string | null): boolean {
  const result = getOverdeckDatabase()
    .prepare(`UPDATE conversations SET awaiting_start = ? WHERE ${LIVE_ROW} AND awaiting_start = ?`)
    .run(to, name, from);
  return Number(result.changes) > 0;
}

/** Stores a new conversation, its first message and where it began (PAN-8315) together. An empty text stores no message. */
export function createKeptConversation(opts: CreateConversationOptions, text: string, beganInSimpleView = false): LegacyConversation {
  return inTransaction(() => {
    createConversation(opts);
    getOverdeckDatabase().prepare('UPDATE conversations SET awaiting_start = ? WHERE name = ?').run(WAITING, opts.name);
    if (beganInSimpleView) markBeganInSimpleView(opts.name);
    if (text) insertFirstStartMessage(opts.name, text, Date.now());
    return getConversationByName(opts.name)!;
  });
}

export type KeepResult = InsertStartMessageResult | { status: 'not-waiting' };

/**
 * Adds a message behind the kept ones. On a failed conversation it also starts a new try.
 * A `clientMessageId` that is stored already adds nothing: the page sent the message again because
 * the answer got lost. That comes first, because the conversation can have started since (PAN-8248).
 */
export function keepMessageForStart(name: string, text: unknown, clientMessageId?: string): KeepResult {
  let added = false;
  const result = inTransaction((): KeepResult => {
    const stored = clientMessageId === undefined ? null : findByClientMessageId(name, clientMessageId);
    if (stored) return { status: 'kept', message: stored };
    const conv = getConversationByName(name);
    if (!conv?.awaitingStart || conv.status !== 'active' || conv.archivedAt) return { status: 'not-waiting' };
    const inserted = insertStartMessage(name, text, Date.now(), clientMessageId);
    added = inserted.status === 'kept';
    if (added && conv.awaitingStart === FAILED) retryStart(name);
    return inserted;
  });
  if (added) wakeKeptStart(name);
  return result;
}

/** Takes the start of a waiting conversation. Null: it does not wait, or somebody else has it. */
export function beginStartAttempt(name: string): string | null {
  const token = randomUUID();
  return moveAwaitingStart(name, WAITING, token) ? token : null;
}

/**
 * Boot: gives every attempt of another process a new token of this one, so the old process can
 * write nothing more. A stopped or archived conversation is left out: Resume brings it back.
 */
export function takeOverStartAttempts(): { name: string; token: string }[] {
  return inTransaction(() => getOverdeckDatabase()
    .prepare(`
      SELECT name, awaiting_start AS token FROM conversations
      WHERE awaiting_start IS NOT NULL AND awaiting_start NOT IN ('${WAITING}', '${FAILED}')
        AND status = 'active' AND archived_at IS NULL
      ORDER BY created_at, rowid
    `)
    .all<{ name: string; token: string }>()
    .map((attempt) => {
      const token = randomUUID();
      moveAwaitingStart(attempt.name, attempt.token, token);
      return { name: attempt.name, token };
    }));
}

/** True while `token` is the attempt of a conversation that is neither stopped nor archived. */
export function ownsStartAttempt(name: string, token: string): boolean {
  if (token === WAITING || token === FAILED) return false;
  return getOverdeckDatabase()
    .prepare(`SELECT 1 FROM conversations WHERE ${LIVE_ROW} AND awaiting_start = ?`)
    .get(name, token) !== undefined;
}

/**
 * The messages one paste can carry, from the head: joined they stay within the length limit, and
 * one that starts with `/` is never joined, because a command works only at the start of a prompt.
 */
function firstDelivery(pending: readonly ScheduledMessage[]): ScheduledMessage[] {
  const group: ScheduledMessage[] = [];
  let length = 0;
  for (const message of pending) {
    const isCommand = message.text.trimStart().startsWith('/');
    if (group.length > 0) {
      length += KEPT_MESSAGE_SEPARATOR.length;
      if (isCommand || length + message.text.length > MAX_SCHEDULED_TEXT_LENGTH) break;
    }
    group.push(message);
    length += message.text.length;
    if (isCommand) break;
  }
  return group;
}

/** Claims (`pending` → `sending`) the messages of the first delivery, in order. */
export function claimKeptMessages(name: string, token: string): ScheduledMessage[] {
  return inTransaction(() => {
    if (!ownsStartAttempt(name, token)) return [];
    const now = Date.now();
    const pending = listStartMessages(name).filter((message) => message.status === 'pending');
    return firstDelivery(pending)
      .filter((message) => claimScheduledMessage(message.id, now))
      .map((message) => ({ ...message, status: 'sending' as const }));
  });
}

/**
 * The first delivery arrived: the conversation has started. Messages that were not part of it
 * become ordinary queued messages. Returns how many.
 */
export function finishStart(name: string, token: string): number {
  return inTransaction(() => {
    if (!ownsStartAttempt(name, token)) return 0;
    moveAwaitingStart(name, token, null);
    return finishStartMessages(name, Date.now());
  });
}

/** Gives the start back: the claimed messages are known not to have arrived. */
export function releaseStart(name: string, token: string): void {
  inTransaction(() => {
    if (!ownsStartAttempt(name, token)) return;
    moveAwaitingStart(name, token, WAITING);
    releaseStartMessages(name, Date.now());
  });
}

/** The start failed for good. The messages stay, and `reason` is the raw cause for the details card. */
export function failStart(name: string, token: string, reason: string): void {
  inTransaction(() => {
    if (!ownsStartAttempt(name, token)) return;
    moveAwaitingStart(name, token, FAILED);
    getOverdeckDatabase().prepare('UPDATE conversations SET spawn_error = ? WHERE name = ?').run(reason, name);
    releaseStartMessages(name, Date.now());
  });
}

/**
 * A person starts a failed, stopped or archived conversation again. Rows an attempt claimed before
 * a stop stay `sending`: the next attempt reads the transcript before it sends them again.
 */
export function retryStart(name: string): boolean {
  const result = getOverdeckDatabase()
    .prepare(`
      UPDATE conversations
      SET awaiting_start = '${WAITING}', status = 'active', ended_at = NULL, archived_at = NULL,
          spawn_error = NULL, stopped_on_purpose_at = NULL
      WHERE name = ? AND awaiting_start IS NOT NULL
        AND (awaiting_start = '${FAILED}' OR status != 'active' OR archived_at IS NOT NULL)
    `)
    .run(name);
  return Number(result.changes) > 0;
}

/** The conversations that wait and that nobody launches now, oldest first. */
export function listWaitingStarts(): string[] {
  return getOverdeckDatabase()
    .prepare(`SELECT name FROM conversations WHERE awaiting_start = '${WAITING}' AND status = 'active' AND archived_at IS NULL ORDER BY created_at, rowid`)
    .all<{ name: string }>()
    .map(({ name }) => name);
}

/** `retry`: a person pressed Try again, so failed installs start again too. */
export interface KeptStartWake {
  retry?: boolean;
}
type WakeListener = (name: string, wake: KeptStartWake) => void;
const wakeListeners = new Set<WakeListener>();

/** Calls `listener` when a conversation may be able to start. Returns the unsubscribe. */
export function onKeptStartWake(listener: WakeListener): () => void {
  wakeListeners.add(listener);
  return () => { wakeListeners.delete(listener); };
}

export function wakeKeptStart(name: string, wake: KeptStartWake = {}): void {
  for (const listener of wakeListeners) listener(name, wake);
}
