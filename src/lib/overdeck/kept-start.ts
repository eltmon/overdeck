/**
 * Messages kept until their conversation can start (PAN-8169).
 *
 * A new conversation is stored first and launched second. Until its first start
 * has delivered, `conversations.awaiting_start` says where it stands:
 *
 *   NULL            not waiting: it started, or it never waited
 *   ask-account     it began in the simple view, and nobody knows yet which account it goes to; the
 *                   driver ends this when an account is signed in, and a person by a choice (PAN-8316)
 *   change-account  a person wants another account; only a person ends this
 *   waiting         nobody launches it now
 *   failed          the last try failed for good; only a person starts a new one
 *   <token>         the attempt with this random token launches and delivers now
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

import type { RuntimeName } from '../runtimes/types.js';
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

export const AWAITING_START_WAITING = 'waiting';
export const AWAITING_START_FAILED = 'failed';
export const AWAITING_START_ASK_ACCOUNT = 'ask-account';
export const AWAITING_START_CHANGE_ACCOUNT = 'change-account';
const [WAITING, FAILED] = [AWAITING_START_WAITING, AWAITING_START_FAILED];
const QUESTIONS = `'${AWAITING_START_ASK_ACCOUNT}', '${AWAITING_START_CHANGE_ACCOUNT}'`;

/** The values of `awaiting_start` that are no attempt token. One that is missing here is taken for an attempt at the next start. */
export const AWAITING_START_WITHOUT_ATTEMPT: readonly string[] =
  [WAITING, FAILED, AWAITING_START_ASK_ACCOUNT, AWAITING_START_CHANGE_ACCOUNT];

/** The raw reason, stored in `spawn_error`, of a start whose message may or may not have arrived. */
export const UNCHECKED_DELIVERY = 'Overdeck could not check whether your message arrived';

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

/**
 * Stores a new conversation, its first message and where it began (PAN-8315) together. An empty text stores no message.
 * One from the simple view asks for the account first: a single check of a `waiting` row already installs its program.
 */
export function createKeptConversation(opts: CreateConversationOptions, text: string, beganInSimpleView = false): LegacyConversation {
  return inTransaction(() => {
    createConversation(opts);
    getOverdeckDatabase().prepare('UPDATE conversations SET awaiting_start = ? WHERE name = ?')
      .run(beganInSimpleView ? AWAITING_START_ASK_ACCOUNT : WAITING, opts.name);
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

/** The program of a conversation. No other column of its row depends on it. */
export interface StartProgram {
  readonly harness: RuntimeName;
  readonly model: string;
  readonly effort: string | null;
}

/**
 * Takes the start of a waiting conversation. Null: it does not wait, or somebody else has it, or its
 * program is no longer the one that was `checked`, because a person changed the account meanwhile.
 */
export function beginStartAttempt(name: string, checked?: Pick<LegacyConversation, 'harness' | 'model'>): string | null {
  const token = randomUUID();
  if (!checked) return moveAwaitingStart(name, WAITING, token) ? token : null;
  const result = getOverdeckDatabase()
    .prepare(`UPDATE conversations SET awaiting_start = ? WHERE ${LIVE_ROW} AND awaiting_start = '${WAITING}' AND harness IS ? AND model IS ?`)
    .run(token, name, checked.harness, checked.model);
  return Number(result.changes) > 0 ? token : null;
}

/** Moves a live row to `to`, with another program when one is given. */
function moveWithProgram(name: string, from: string, to: string, program: StartProgram | null): boolean {
  const result = getOverdeckDatabase()
    .prepare(`
      UPDATE conversations
      SET awaiting_start = ?, spawn_error = NULL${program ? ', harness = ?, model = ?, effort = ?' : ''}
      WHERE ${LIVE_ROW} AND awaiting_start = ?
    `)
    .run(to, ...(program ? [program.harness, program.model, program.effort] : []), name, from);
  return Number(result.changes) > 0;
}

/** The driver knows the account, so the start goes on. Null keeps the program of the row. */
export function answerAccountQuestion(name: string, program: StartProgram | null): boolean {
  return moveWithProgram(name, AWAITING_START_ASK_ACCOUNT, WAITING, program);
}

/** `being-sent`: the message may be out already. */
export type AccountChangeRefusal = 'not-waiting' | 'being-sent';

/** `from`: the state the account can be changed in. */
function accountChange(name: string): { from: string } | AccountChangeRefusal {
  const conv = getConversationByName(name);
  if (!conv?.awaitingStart || conv.status !== 'active' || conv.archivedAt) return 'not-waiting';
  const mayHaveArrived = !AWAITING_START_WITHOUT_ATTEMPT.includes(conv.awaitingStart)
    // A final failure makes the messages `pending` again, so this reason is the only sign.
    || (conv.awaitingStart === FAILED && conv.spawnError === UNCHECKED_DELIVERY)
    || listStartMessages(name).some(({ status }) => status === 'sending');
  return mayHaveArrived ? 'being-sent' : { from: conv.awaitingStart };
}

/** Why `changeStartAccount` would refuse now. Null: it would not. */
export function startAccountChangeRefusal(name: string): AccountChangeRefusal | null {
  const change = accountChange(name);
  return typeof change === 'string' ? change : null;
}

export function canChangeStartAccount(name: string): boolean {
  return startAccountChangeRefusal(name) === null;
}

/**
 * A person chose the account, or wants to choose again (null). Only the transcript of the old
 * program can tell whether a message arrived, so nothing changes once it may have gone out.
 */
export function changeStartAccount(name: string, program: StartProgram | null): 'changed' | AccountChangeRefusal {
  return inTransaction(() => {
    const change = accountChange(name);
    if (typeof change === 'string') return change;
    return moveWithProgram(name, change.from, program ? WAITING : AWAITING_START_CHANGE_ACCOUNT, program) ? 'changed' : 'not-waiting';
  });
}

/**
 * Boot: gives every attempt of another process a new token of this one, so the old process can
 * write nothing more. A stopped or archived conversation is left out: Resume brings it back.
 */
export function takeOverStartAttempts(): { name: string; token: string }[] {
  return inTransaction(() => getOverdeckDatabase()
    .prepare(`
      SELECT name, awaiting_start AS token FROM conversations
      WHERE awaiting_start IS NOT NULL AND awaiting_start NOT IN (${AWAITING_START_WITHOUT_ATTEMPT.map((value) => `'${value}'`).join(', ')})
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
  if (AWAITING_START_WITHOUT_ATTEMPT.includes(token)) return false;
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
 * a stop stay `sending`: the next attempt reads the transcript before it sends them again. One that
 * was stopped at the question about the account comes back to it.
 */
export function retryStart(name: string): boolean {
  const result = getOverdeckDatabase()
    .prepare(`
      UPDATE conversations
      SET awaiting_start = CASE WHEN awaiting_start IN (${QUESTIONS}) THEN awaiting_start ELSE '${WAITING}' END, status = 'active', ended_at = NULL, archived_at = NULL,
          spawn_error = NULL, stopped_on_purpose_at = NULL
      WHERE name = ? AND awaiting_start IS NOT NULL
        AND (awaiting_start = '${FAILED}' OR status != 'active' OR archived_at IS NOT NULL)
    `)
    .run(name);
  return Number(result.changes) > 0;
}

/** The conversations that wait, or ask for the account, and that nobody launches now, oldest first. */
export function listWaitingStarts(): string[] {
  return getOverdeckDatabase()
    .prepare(`SELECT name FROM conversations WHERE awaiting_start IN ('${WAITING}', '${AWAITING_START_ASK_ACCOUNT}') AND status = 'active' AND archived_at IS NULL ORDER BY created_at, rowid`)
    .all<{ name: string }>()
    .map(({ name }) => name);
}

/** `retry`: a person pressed Try again, so failed installs start again too. */
export interface KeptStartWake {
  retry?: boolean;
  /** The message goes to another account now, so the failed tries of the old one no longer count (PAN-8316). */
  otherProgram?: boolean;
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
