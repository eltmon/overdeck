/**
 * Messages of Overdeck that go out at once (PAN-8465), which is what happens unless the owner chose to see them first.
 * Each one is still an entry of `foreign_messages`, marked `context.atOnce`, so one event makes one message, a restart
 * does not send it twice, and its files go as the ones of a kept answer do. Nothing of it is a card: the entry is not in
 * the feed, no countdown runs for it, and it is not under "Decided".
 *
 * Nothing here waits for the owner. What cannot go out ends, and the conversation hears why:
 *
 * - the check for keys and passwords found something, or a file changed or is gone;
 * - the service refused it or did not confirm it. It is tried once more only when that cannot post it twice;
 * - the conversation sent `AT_ONCE_PER_HOUR` messages within an hour, which is a conversation that goes round in circles;
 * - a restart cut the delivery off. It may have arrived, so it is not sent again.
 *
 * The log carries ids and outcomes only, never a text or a name.
 */
import type { MessageService } from '@overdeck/contracts';

import {
  claimForeignMessage,
  countAtOnceMessages,
  endForeignMessage,
  type ForeignMessageRecord,
  getForeignMessage,
  listLiveForeignMessages,
} from '../../../lib/overdeck/foreign-message-records.js';
import type { makeAnswerFileSender, PostFilesHow, AnswerFile } from './approval-answer-files.js';
import type { LastLook } from './approval-last-look.js';
import { SERVICE_NAMES } from './approval-refusals.js';

/** How many messages of one conversation go out within an hour. Only a loop reaches it. */
export const AT_ONCE_PER_HOUR = 60;
export const AT_ONCE_RETRY_PAUSE_MS = 2_000;
const HOUR_MS = 60 * 60_000;

/** Why a message did not go out. Each one is for the conversation. */
export const AT_ONCE_WHY = {
  secret: 'The check for keys and passwords found something, so nothing was sent. Leave it out and send a clean version.',
  changed: (file: string) => `${file} changed or is gone since you named it, so nothing was sent. Prepare it again.`,
  limit: `This conversation sent ${AT_ONCE_PER_HOUR} messages to chats within an hour, so nothing was sent. Wait before you send more.`,
  off: (service: string) => `${service} is not connected to this Overdeck now, so nothing was sent.`,
  failed: (service: string, why: string) =>
    `${service} did not take it, or did not confirm it (${why.replace(/[.\s]+$/, '')}). Overdeck does not send it again by itself. It may be missing there, or may stand there in part.`,
  cutOff: 'Overdeck restarted while it sent this, so it may have arrived. It was not sent again.',
} as const;

/** What the sender needs of a door of the gate. */
export interface AtOnceDoor {
  tell(payload: unknown, text: string): Promise<void>;
  postAnswer?(payload: unknown, text: string): Promise<void>;
  postFiles?(payload: unknown, files: readonly AnswerFile[], how: PostFilesHow): Promise<void>;
  /** Whether a second try cannot post it twice. Absent: never. */
  mayRepeat?(error: unknown, what: 'text' | 'files'): boolean;
}

export interface AtOnceDeps {
  now(): number;
  log(id: string, outcome: string): void;
  door(name: string): AtOnceDoor | null;
  /** The entries this process is sending right now. */
  readonly sending: Set<string>;
  /** Resolves when the files of the entry are on the card or on the disk. */
  filesLoaded(record: ForeignMessageRecord): Promise<void>;
  forgetFiles(record: ForeignMessageRecord): void;
  readonly lastLook: Pick<LastLook, 'changedFile'>;
  readonly sender: Pick<ReturnType<typeof makeAnswerFileSender>, 'send'>;
  /** Hands words of Overdeck to a conversation. */
  notify(conversation: string, text: string): void;
  /** Posts a fixed line where the answer would stand. */
  tellNotSent(record: ForeignMessageRecord): void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function makeAtOnce(deps: AtOnceDeps) {
  function end(record: ForeignMessageRecord, from: 'waiting' | 'sending', why: string): string {
    if (endForeignMessage(record.id, record.revision, from, { status: 'expired', reason: why, nowMs: deps.now() })) {
      deps.forgetFiles(record);
      deps.log(record.id, 'not_sent');
    }
    return why;
  }

  /** One try. Null when all of it arrived. */
  async function tryOnce(record: ForeignMessageRecord, door: AtOnceDoor): Promise<{ readonly error: unknown; readonly what: 'text' | 'files' } | null> {
    const { payload, text, context: { answerFiles } } = record;
    let failed: { error: unknown; what: 'text' | 'files' } | null = null;
    const noted = (what: 'text' | 'files') => (error: unknown): never => {
      failed = { error, what };
      throw error;
    };
    const postText = (words: string): Promise<void> => door.postAnswer!(payload, words).catch(noted('text'));
    if (answerFiles === undefined) {
      await postText(text).catch(() => undefined);
      return failed;
    }
    const notArrived = await deps.sender.send(record, answerFiles, {
      postText,
      postFiles: door.postFiles === undefined ? null : (files, how) => door.postFiles!(payload, files, how).catch(noted('files')),
    }, { text, withFiles: true });
    // A file that is gone from the disk fails no post.
    return notArrived === null ? null : failed ?? { error: new Error(notArrived), what: 'files' };
  }

  async function deliver(record: ForeignMessageRecord): Promise<string | null> {
    const { id, context } = record;
    const service = SERVICE_NAMES[record.door as MessageService];
    const door = deps.door(record.door);
    if (door?.postAnswer === undefined) return end(record, 'waiting', AT_ONCE_WHY.off(service));
    if (context.outgoing?.secret) return end(record, 'waiting', AT_ONCE_WHY.secret);
    if (context.answerFiles !== undefined) {
      await deps.filesLoaded(record);
      const changed = await deps.lastLook.changedFile(record);
      if (changed !== null) return end(record, 'waiting', AT_ONCE_WHY.changed(changed));
    }
    // Nothing waits between the count and the claim, so two cannot both take the last place.
    if (countAtOnceMessages(context.atOnce!.conversation, deps.now() - HOUR_MS) >= AT_ONCE_PER_HOUR) return end(record, 'waiting', AT_ONCE_WHY.limit);
    if (!claimForeignMessage(id, record.revision, { editedText: null, answerFirst: false, nowMs: deps.now() })) return null;

    for (let attempt = 1; ; attempt += 1) {
      // Read anew: a first try notes the files that arrived, and they do not go again.
      const failed = await tryOnce(getForeignMessage(id)!, door);
      if (failed === null) break;
      if (attempt === 2 || door.mayRepeat?.(failed.error, failed.what) !== true) return end(record, 'sending', AT_ONCE_WHY.failed(service, messageOf(failed.error)));
      await new Promise((resolve) => setTimeout(resolve, AT_ONCE_RETRY_PAUSE_MS));
    }
    endForeignMessage(id, record.revision, 'sending', { status: 'sent', nowMs: deps.now() });
    deps.forgetFiles(record);
    deps.log(id, 'sent_at_once');
    return null;
  }

  /** Sends an entry that goes out at once. Null: it was sent, or is not ours to send. Else why nothing arrived. */
  async function send(id: string): Promise<string | null> {
    const record = getForeignMessage(id);
    if (record?.status !== 'waiting' || record.context.atOnce === undefined || deps.sending.has(id)) return null;
    deps.sending.add(id);
    try {
      return await deliver(record);
    } catch (error) {
      const now = getForeignMessage(id);
      const from = now?.status === 'sending' ? 'sending' : 'waiting';
      return end(record, from, AT_ONCE_WHY.failed(SERVICE_NAMES[record.door as MessageService], messageOf(error)));
    } finally {
      deps.sending.delete(id);
    }
  }

  /** Tells the conversation, and for an answer the place where somebody waits for it. */
  function report(record: ForeignMessageRecord, why: string): void {
    const { conversation, messageId } = record.context.atOnce!;
    const where = `${record.placeLabel} (${SERVICE_NAMES[record.door as MessageService]})`;
    if (messageId === null) {
      deps.notify(conversation, `From Overdeck: your message for ${where} was not sent. ${why} To send it, use the tool prepare_chat_message.`);
      return;
    }
    deps.notify(conversation, `From Overdeck: your answer to chat message ${messageId} in ${where} was not sent. ${why} To answer, use the tool prepare_chat_message with reply_to "${messageId}".`);
    deps.tellNotSent(record);
  }

  /** Sends, and reports what did not arrive. For a caller that does not wait for a result. */
  async function sendAndReport(id: string): Promise<void> {
    const why = await send(id);
    const record = why === null ? null : getForeignMessage(id);
    if (why !== null && record !== null) report(record, why);
  }

  /**
   * What a restart left. One that was cut off in the delivery waits with an error (`reopenCutOff` of the gate) and ends
   * here. One that never began goes now.
   */
  async function recover(): Promise<void> {
    for (const record of listLiveForeignMessages()) {
      if (record.context.atOnce === undefined || record.status !== 'waiting') continue;
      if (record.lastError === null) await sendAndReport(record.id);
      else report(record, end(record, 'waiting', AT_ONCE_WHY.cutOff));
    }
  }

  return { send, sendAndReport, recover };
}
