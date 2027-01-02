/**
 * What the owner sees of the entries of the approval gate (`approval-gate.ts`): the cards, the ones under "Decided",
 * and the people with a countdown. It decides nothing.
 */
import { chatFileWhyText, type MessageService, type MessageTarget, type ToApproveAttachments, type ToApproveDecided, type ToApproveEntry, type ToApproveFeed, type ToApproveTarget } from '@overdeck/contracts';

import {
  type ForeignMessagePerson,
  type ForeignMessageRecipient,
  type ForeignMessageRecord,
  getForeignMessage,
  getForeignMessageSetting,
  listEndedForeignMessages,
  listForeignMessagePeople,
  listForeignMessageRecipients,
  listLiveForeignMessages,
} from '../../../lib/overdeck/foreign-message-records.js';
import { isAutomaticPaused, type makeApprovalCountdown } from './approval-countdown.js';
import { automaticOf, type makeOutgoing, recipientsNow } from './approval-outgoing.js';
import type { makeWorkGrants, TiedPlaces } from './approval-work.js';
import type { ChatFiles } from './chat-files.js';

export const DECIDED_SHOWN = 20;
export const NOTICE_SEEN = 'notice_seen';

export interface ApprovalFeedPort {
  readonly files: Pick<ChatFiles, 'view'>;
  filesOf(record: ForeignMessageRecord): { readonly key: string } | null;
  /** Whether the door of an entry refuses an edited text. */
  fixedText(record: ForeignMessageRecord): boolean;
  /** Whether the service of a door posts an answer of a model. */
  takesAnswers(door: string): boolean;
  showFirst(): boolean;
  describeTarget(target: MessageTarget): ToApproveTarget;
  othersCanWrite(): Promise<boolean>;
  readonly ruleOf: ReturnType<typeof makeApprovalCountdown>['ruleOf'];
  readonly partOf: ReturnType<typeof makeOutgoing>['partOf'];
  readonly work: Pick<ReturnType<typeof makeWorkGrants>, 'places' | 'askers' | 'workOf'>;
  /** Opens again what a stopped dashboard left in the delivery. */
  reopenCutOff(): void;
}

export function makeApprovalFeed(port: ApprovalFeedPort) {
  function attachmentsOf(record: ForeignMessageRecord): ToApproveAttachments | null {
    const files = port.filesOf(record);
    if (files === null) return null;
    const set = port.files.view(files.key);
    if (set === null) return { state: 'loading' };
    // What an earlier Send already brought does not go again.
    const arrived = record.kind === 'answer' ? record.passedOn?.kept ?? [] : [];
    return { state: 'ready', kept: set.kept.filter(({ name }) => !arrived.includes(name)).map(({ n, name, type, size, link }) => ({ n, name, type, size, ...(link === undefined ? {} : { link }) })), left: set.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })) };
  }

  /** An issue's agent posts no answer. */
  const canHoldAnswer = (record: ForeignMessageRecord): boolean =>
    record.kind === 'message' && record.target.issueId === null && port.takesAnswers(record.door);

  /** The owner looks at this answer first: they chose that for all, or for this one (PAN-8465). */
  const looksFirst = (entryId: string | null | undefined): boolean => port.showFirst() || (entryId != null && getForeignMessage(entryId)?.answerFirst === true);

  /** A card of Overdeck that would not be one if it were made now. */
  const waitsFromBefore = ({ kind, parentId, context }: ForeignMessageRecord): boolean =>
    kind === 'answer' && (context.prepared !== undefined || context.answerFiles !== undefined || context.mixed === true) && !looksFirst(parentId);

  function entryOf(record: ForeignMessageRecord, people: readonly ForeignMessagePerson[], recipients: readonly ForeignMessageRecipient[], places: TiedPlaces): ToApproveEntry {
    const { context } = record;
    const { prepared } = context;
    const attachments = attachmentsOf(record);
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as MessageService,
      status: record.status,
      revision: record.revision,
      writerId: record.writerId,
      writerName: record.writerName,
      placeLabel: record.placeLabel,
      text: record.text,
      quoted: context.quoted,
      ...(context.quotedWriter === undefined ? {} : { quotedWriter: context.quotedWriter }),
      ...(context.quoteMissing === undefined ? {} : { quoteMissing: context.quoteMissing }),
      ...(context.mixed === undefined ? {} : { mixed: context.mixed }),
      ...(prepared === undefined ? {} : { prepared: { to: prepared.to, ...(prepared.replaced === undefined ? {} : { replaced: prepared.replaced }) } }),
      thread: context.thread,
      files: context.files,
      ...(record.kind === 'message' && port.fixedText(record) ? { fixedText: true as const } : {}),
      ...(attachments === null ? {} : { attachments }),
      repeats: record.repeats,
      arrivedAt: new Date(record.arrivedAtMs).toISOString(),
      target: port.describeTarget(record.target),
      answerFirst: canHoldAnswer(record) ? record.answerFirst : null,
      answers: record.parentId === null ? null : getForeignMessage(record.parentId)?.text ?? null,
      lastError: record.lastError,
      ...(record.kind === 'message' ? { automatic: automaticOf(record, port.ruleOf(record, people)) } : port.partOf(record, recipients)),
      ...(waitsFromBefore(record) ? { newOnesGoOut: true as const } : {}),
      ...port.work.workOf(record, places),
    };
  }

  function decidedOf(record: ForeignMessageRecord): ToApproveDecided {
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as MessageService,
      status: record.status,
      writerId: record.writerId,
      writerName: record.writerName,
      placeLabel: record.placeLabel,
      text: record.text,
      arrivedAt: new Date(record.arrivedAtMs).toISOString(),
      endedAt: new Date(record.endedAtMs ?? record.arrivedAtMs).toISOString(),
      editedText: record.editedText,
      reason: record.reason,
      // A try that failed, or that started nothing, passed nothing on.
      ...(record.status !== 'sent' || record.reason !== null || record.passedOn === null ? {} : {
        files: { passedOn: record.passedOn.kept, left: record.passedOn.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })) },
      }),
      ...(record.status === 'sent' && record.autoSeconds !== null ? { automaticAfter: record.autoSeconds } : {}),
      ...(record.context.prepared === undefined ? {} : { prepared: true }),
    };
  }

  const peopleNow = (people = listForeignMessagePeople()): Required<Pick<ToApproveFeed, 'people' | 'recipients' | 'paused' | 'showFirst'>> => ({
    showFirst: port.showFirst(),
    people: people.map(({ id, door, writerId, writerName, seconds, sinceMs }) => ({
      id, service: door as MessageService, writerId, writerName, seconds, since: new Date(sinceMs).toISOString(),
    })),
    recipients: recipientsNow(),
    paused: isAutomaticPaused(),
  });

  /** Nothing in it changes by itself, so a reader can compare two answers to see whether anything changed. */
  async function feed(): Promise<ToApproveFeed> {
    port.reopenCutOff();
    const people = listForeignMessagePeople();
    const recipients = listForeignMessageRecipients();
    const places = await port.work.places();
    return {
      entries: listLiveForeignMessages().filter(({ context }) => context.atOnce === undefined).map((record) => entryOf(record, people, recipients, places)),
      decided: listEndedForeignMessages(DECIDED_SHOWN).map(decidedOf),
      othersCanWrite: await port.othersCanWrite(),
      noticeSeen: getForeignMessageSetting(NOTICE_SEEN) !== null,
      ...peopleNow(people),
      askers: port.work.askers(places),
    };
  }

  return { attachmentsOf, canHoldAnswer, looksFirst, peopleNow, feed };
}
