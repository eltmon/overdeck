/**
 * The entries of "To approve" that Overdeck wants to post: answers the owner sees first, answers of a tied conversation
 * that need a look, and messages that a conversation prepared by itself. `approval-gate.ts` sends and ends them, and
 * `approval-outgoing.ts` says which of them a countdown may send.
 *
 * A prepared message (PAN-8348) is an entry of kind `answer` with the mark `prepared`. Its place hears nothing before the
 * it is sent, so nothing here tells it. One waits for each tie: a newer one ends the one that waits, in one
 * transaction, and is an entry of its own, because the owner may have read or edited the old text. While the old one is
 * being sent, the newer one is refused.
 *
 * An answer with files and a prepared message keep whom they are for, when that is certain, and whether a secret was found
 * in them (PAN-8410). The answer to a question of the owner is for nobody else.
 *
 * Unless the owner chose to see messages of Overdeck first, none of them waits (PAN-8465): `keepAnswer` and
 * `sendPrepared` keep an entry that `approval-at-once.ts` sends straight away. Only an answer that the owner asked to
 * see, with "Show me the answer first", still waits.
 *
 * The log carries ids and outcomes only, never a text or a name.
 */
import type { MessageService, ToApprovePrepared } from '@overdeck/contracts';

import {
  answerWithFilesKey,
  type ForeignMessageRecord,
  getForeignMessage,
  getForeignMessageByEvent,
  insertForeignMessage,
  insertPreparedMessage,
  livePreparedMessage,
  oweForeignCountdownText,
} from '../../../lib/overdeck/foreign-message-records.js';
import type { AnswerSource, KeptAnswer } from './approval-answer-files.js';

/** What the gate lends to this module. */
export interface KeptAnswersPort {
  now(): number;
  newId(): string;
  log(id: string, outcome: string): void;
  /** The door is there, and it can post an answer. */
  takesAnswers(door: string): boolean;
  loadFiles(record: ForeignMessageRecord): void;
  forgetFiles(record: ForeignMessageRecord): void;
  reopenCutOff(): void;
  changed(): void;
  /** A countdown will send the entry by itself (PAN-8410), so the thread hears that it waits only when that ends. */
  willCount(id: string): boolean;
  /** The owner chose to see messages of Overdeck before they go out. */
  showFirst(): boolean;
  /** `approval-at-once.ts`: sends the entry and reports what did not arrive, without a wait. */
  sendAndReport(id: string): void;
  /** The same for a caller that reads why nothing arrived; null: it was sent. */
  send(id: string): Promise<string | null>;
  /** Tells the thread that the answer waits: for a look the owner asked for, or because it has files. */
  tellWaits(entry: Pick<ForeignMessageRecord, 'id' | 'door' | 'payload'>, ownerName: string | null, why: 'first' | 'files'): void;
}

/** A message that a conversation prepared for its connected place. */
export interface PreparedMessage {
  /** New for each message, and the same for every try to send it. */
  readonly id: string;
  readonly tieId: string;
  readonly door: MessageService;
  /** What the door needs to post it, now or after a restart. */
  readonly payload: unknown;
  readonly owner: { readonly id: string; readonly name: string };
  readonly place: { readonly key: string; readonly label: string };
  readonly threadKey: string;
  readonly conversation: string;
  readonly text: string;
  readonly to: ToApprovePrepared['to'];
  /** The writer of the message that it answers; null when nobody can be sure whom it is for (PAN-8410). */
  readonly person: { readonly id: string; readonly name: string | null } | null;
  /** As in `KeptAnswer`. */
  readonly secret?: true;
  readonly files?: KeptAnswer['files'];
}

type Outgoing = NonNullable<ForeignMessageRecord['context']['outgoing']>;

const outgoingOf = (person: Outgoing['person'], secret: true | undefined): Outgoing => ({ person, ...(secret === undefined ? {} : { secret }) });

export function makeKeptAnswers(port: KeptAnswersPort) {
  /**
   * Keeps an answer for the owner when one of the messages it may answer was approved with "Show me the answer
   * first". False: post it. `answer` names it, so a second look at the same answer makes no second entry.
   */
  function holdAnswer(entryIds: readonly string[], answer: string, text: string): boolean {
    const asked = entryIds.map(getForeignMessage);
    const parent = asked.findLast((record) => record?.answerFirst);
    if (parent === undefined || parent === null) {
      // An entry is kept for 30 days, so one that is missing is a lost database. Nobody knows what the owner chose.
      const isLost = asked.includes(null);
      if (isLost) port.log(entryIds.join(','), 'answer_not_posted');
      return isLost;
    }
    const eventKey = `answer:${parent.id}:${answer}`;
    if (getForeignMessageByEvent(eventKey) !== null) return true;
    const { door, payload, writerId, writerName, placeKey, placeLabel, threadKey, target, context } = parent;
    const id = port.newId();
    insertForeignMessage({
      id, eventKey, kind: 'answer', parentId: parent.id, door, payload, writerId, writerName, placeKey, placeLabel, threadKey, text,
      target: { ...target, projects: [] },
      context: { ownerName: context.ownerName, quoted: null, thread: null, files: 0 },
      answerFirst: false,
      arrivedAtMs: port.now(),
    });
    port.log(id, 'answer_waits');
    port.changed();
    port.tellWaits({ id, door, payload }, context.ownerName, 'first');
    return true;
  }

  /**
   * Keeps the answer of a turn in which something else spoke, because it may be private, or one with files: the
   * owner sends it, or a countdown of theirs the one with files. `answer` names it, as in `holdAnswer`. Of a mixed one the caller tells the thread. False when it
   * could never be posted.
   */
  function keepAnswer(from: AnswerSource, answer: string, text: string, { mixed, files, secret, conversation }: KeptAnswer): boolean {
    const eventKey = files === undefined ? `answer:mixed:${answer}` : answerWithFilesKey(answer);
    if (getForeignMessageByEvent(eventKey) !== null) return true;
    const parent = 'entryId' in from ? getForeignMessage(from.entryId) : null;
    if ('entryId' in from && parent === null) return false;
    const source = 'entryId' in from ? parent! : {
      door: from.door, payload: from.payload, writerId: from.writer.id, writerName: from.writer.name, placeKey: from.place.key, placeLabel: from.place.label, threadKey: from.threadKey,
      target: { issueId: null, conversation: from.conversation, projectKey: null }, context: { ownerName: from.writer.name },
    };
    const { door, payload, writerId, writerName, placeKey, placeLabel, threadKey, target, context } = source;
    if (text.trim() === '' || !port.takesAnswers(door)) return false;
    const id = port.newId();
    // A mixed one never goes out by itself: its conversation is asked to send it (`looksFirst` of the gate).
    const atOnce = mixed || parent?.answerFirst || port.showFirst()
      ? undefined
      : { conversation: conversation ?? target.conversation ?? '', messageId: answer };
    insertForeignMessage({
      id, eventKey, kind: 'answer', parentId: parent?.id ?? null, door, payload, writerId, writerName, placeKey, placeLabel, threadKey, text,
      target: { ...target, projects: [] },
      context: { ownerName: context.ownerName, quoted: null, thread: null, files: files?.names.length ?? 0, ...(mixed ? { mixed } : {}), ...(files === undefined ? {} : { answerFiles: files, outgoing: outgoingOf(parent === null ? null : { id: parent.writerId, name: parent.writerName }, secret) }), ...(atOnce === undefined ? {} : { atOnce }) },
      answerFirst: false,
      arrivedAtMs: port.now(),
    });
    if (atOnce !== undefined) {
      port.sendAndReport(id);
      return true;
    }
    port.log(id, `${mixed ? 'mixed_answer' : 'answer'}${files === undefined ? '' : '_with_files'}_waits`);
    const kept = getForeignMessage(id);
    if (kept !== null) port.loadFiles(kept);
    port.changed();
    if (mixed) return true;
    if (port.willCount(id)) oweForeignCountdownText(id);
    else port.tellWaits({ id, door, payload }, context.ownerName, 'files');
    return true;
  }

  /**
   * Keeps a message that a conversation prepared, in the place of the one of the same tie that waits. `off`: its service
   * is not connected now. After anything but `waits` and `replaced` nothing is kept, and the caller deletes the files.
   */
  function keepPrepared(message: PreparedMessage): 'waits' | 'replaced' | 'being-sent' | 'off' | 'empty' {
    const { tieId, door, payload, owner, place, threadKey, conversation, text, to, person, secret, files } = message;
    if (text.trim() === '') return 'empty';
    if (!port.takesAnswers(door)) return 'off';
    // Else an entry that a restart left half sent would stand in the way for ever.
    port.reopenCutOff();
    const before = livePreparedMessage(tieId);
    if (before?.status === 'sending') return 'being-sent';
    const replaced = before === null ? {} : { replaced: { trouble: before.lastError ?? before.context.prepared?.replaced?.trouble ?? null } };
    const id = port.newId();
    const isKept = insertPreparedMessage({
      id, eventKey: `prepared:${message.id}`, kind: 'answer', parentId: null, door, payload, writerId: owner.id, writerName: owner.name, placeKey: place.key, placeLabel: place.label, threadKey, text,
      target: { issueId: null, conversation, projectKey: null, projects: [] },
      context: { ownerName: owner.name, quoted: null, thread: null, files: files?.names.length ?? 0, prepared: { tieId, to, ...replaced }, outgoing: outgoingOf(person, secret), ...(files === undefined ? {} : { answerFiles: files }) },
      answerFirst: false,
      arrivedAtMs: port.now(),
    }, before, port.now());
    if (!isKept) return 'being-sent';
    port.log(id, `prepared${files === undefined ? '' : '_with_files'}_waits`);
    if (before !== null) {
      port.forgetFiles(before);
      port.log(before.id, 'replaced');
    }
    const kept = getForeignMessage(id);
    if (kept !== null) port.loadFiles(kept);
    port.changed();
    return before === null ? 'waits' : 'replaced';
  }

  /**
   * Sends a prepared message at once (PAN-8465). It takes the place of none that waits: what waits is for the owner.
   * `off` and `empty` as in `keepPrepared`, and the caller deletes the files; null: it was sent; else why it was not.
   */
  async function sendPrepared(message: PreparedMessage): Promise<'off' | 'empty' | { readonly why: string } | null> {
    const { tieId, door, payload, owner, place, threadKey, conversation, text, to, person, secret, files } = message;
    if (text.trim() === '') return 'empty';
    if (!port.takesAnswers(door)) return 'off';
    const id = port.newId();
    insertForeignMessage({
      id, eventKey: `prepared:${message.id}`, kind: 'answer', parentId: null, door, payload, writerId: owner.id, writerName: owner.name, placeKey: place.key, placeLabel: place.label, threadKey, text,
      target: { issueId: null, conversation, projectKey: null, projects: [] },
      context: { ownerName: owner.name, quoted: null, thread: null, files: files?.names.length ?? 0, prepared: { tieId, to }, outgoing: outgoingOf(person, secret), atOnce: { conversation, messageId: null }, ...(files === undefined ? {} : { answerFiles: files }) },
      answerFirst: false,
      arrivedAtMs: port.now(),
    });
    const why = await port.send(id);
    return why === null ? null : { why };
  }

  return { holdAnswer, keepAnswer, keepPrepared, sendPrepared };
}
