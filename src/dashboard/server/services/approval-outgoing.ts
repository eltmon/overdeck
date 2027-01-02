/**
 * Messages of Overdeck that go out by themselves (PAN-8410): answers with files, and messages that a conversation
 * prepared. The owner chooses one person in one place. The countdown is the one of `approval-countdown.ts`; this module
 * says which of these messages may count, and for whom.
 *
 * - The person is an id that Overdeck stored itself when it kept the message: the writer of what it answers. A name in a
 *   text never counts, and a message without a certain person always waits.
 * - What the owner would stop waits with a sentence for the card: a secret, a turn in which something else spoke, an
 *   answer that they wanted to see first, a file that goes out as a download link (PAN-8329). Everybody who has such a link
 *   can load the file, also outside the place, and the switch says only that everybody in the place can read it.
 * - At most `OUTGOING_PER_HOUR` in 60 minutes for each person, in all places of an account. One above that waits until
 *   the owner decides, also after the hour, or a loop would go on with nobody looking.
 * - At zero the last look (`approval-last-look.ts`) decides.
 * - Only while the owner wants to see messages of Overdeck first (PAN-8465). Else new ones go out at once, and one that
 *   waits from before stays with the owner.
 * - The thread hears nothing of a countdown. Only while an answer waits for the owner does a line there say so.
 *
 * The log carries ids and outcomes only.
 */
import type { MessageService, ToApproveAutomatic, ToApproveEntry, ToApproveRecipient } from '@overdeck/contracts';

import {
  countAutomaticMessagesFor,
  deleteForeignMessageRecipient,
  type ForeignMessageRecipient,
  type ForeignMessageRecord,
  getForeignMessage,
  listForeignMessageRecipients,
  listLiveForeignMessages,
  putForeignMessageRecipient,
  releaseForeignMessage,
} from '../../../lib/overdeck/foreign-message-records.js';
import { isAutomaticPaused, type OutgoingCountdown } from './approval-countdown.js';
import { type LastLook, type LastLookDoor, placeOf } from './approval-last-look.js';
import { DECIDED, type GateResult, NO_CERTAIN_PERSON, PEOPLE_NOT_READ, serviceOff } from './approval-refusals.js';
import type { ChatFiles } from './chat-files.js';

/** How many messages for one person go out by themselves within an hour. */
export const OUTGOING_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;

/** Why a message waits. Each one begins a sentence. */
const WAITS = {
  newMessage: 'It starts a new message, and nobody can be sure whom it is for,',
  toOwner: 'It answers your own message,',
  old: 'Overdeck kept it before it could send such messages by itself,',
  secret: 'The check for keys and passwords found something,',
  mixed: 'Something else was written in the conversation during this turn,',
  answerFirst: 'You wanted to see this answer first,',
  fileMissing: 'Not every file is on this computer any more,',
  link: 'A file goes out as a download link, which also works outside this space,',
  mayHaveArrived: 'An earlier try to send it may have arrived,',
  limit: (person: string) => `Within an hour, ${OUTGOING_PER_HOUR} messages for ${person} went out by themselves or count now,`,
} as const;

export interface OutgoingDeps {
  now(): number;
  newId(): string;
  log(id: string, outcome: string): void;
  door(name: string): LastLookDoor | null;
  showFirst(): boolean;
  readonly files: Pick<ChatFiles, 'view'>;
  readonly lastLook: LastLook;
  /** Shows in the thread of an answer that it waits. */
  tellWaits(record: ForeignMessageRecord): void;
}

/** A message of Overdeck that can go out by itself. An answer without files that the owner wanted to see first is none. */
export const isOutgoing = ({ kind, context }: Pick<ForeignMessageRecord, 'kind' | 'context'>): boolean =>
  kind === 'answer' && context.atOnce === undefined && (context.answerFiles !== undefined || context.prepared !== undefined);

/** What the page gets of a countdown, for both directions. */
export function automaticOf({ status, autoAtMs, autoSeconds, autoOff }: ForeignMessageRecord, rule: { readonly id: string; readonly seconds: number } | null): ToApproveAutomatic {
  return {
    rule: rule === null ? null : { id: rule.id, seconds: rule.seconds },
    countdown: status !== 'waiting' || autoAtMs === null || autoSeconds === null ? null : { endsAt: new Date(autoAtMs).toISOString(), seconds: autoSeconds },
    // After a press that failed there is no length, and `lastError` says it all.
    stopped: autoOff === 'look' || (autoOff === 'failed' && autoSeconds !== null) ? 'failed' : autoOff === 'owner' ? 'owner' : null,
  };
}

export const recipientsNow = (): ToApproveRecipient[] => listForeignMessageRecipients().map(({ id, door, personId, personName, placeLabel, seconds, sinceMs }) => ({
  id, service: door as MessageService, personId, personName, placeLabel, seconds, since: new Date(sinceMs).toISOString(),
}));

/** Ends the rules of one place, or of all places of an account. */
export function forgetRecipients(door: string, account: string, placeKey?: string): void {
  for (const rule of listForeignMessageRecipients()) {
    if (rule.door === door && rule.account === account && (placeKey === undefined || rule.placeKey === placeKey)) deleteForeignMessageRecipient(rule.id);
  }
}

export function makeOutgoing(deps: OutgoingDeps) {
  const personOf = (record: ForeignMessageRecord): string | null => {
    const person = record.context.outgoing?.person;
    const account = person ? deps.door(record.door)?.account(record.payload) : undefined;
    return person && account !== undefined ? `${record.door}|${account}|${person.id}` : null;
  };

  /** The rule for the person in the place of an entry. */
  function ruleOf({ door, payload, placeKey, context }: ForeignMessageRecord, rules: readonly ForeignMessageRecipient[] = listForeignMessageRecipients()): ForeignMessageRecipient | null {
    const personId = context.outgoing?.person?.id;
    const own = rules.filter((rule) => rule.door === door && rule.placeKey === placeKey && rule.personId === personId);
    if (own.length === 0) return null;
    const account = deps.door(door)?.account(payload);
    return own.find((rule) => rule.account === account) ?? null;
  }

  function reasonOf({ context, parentId, autoOff, lastError }: ForeignMessageRecord): string | null {
    const { outgoing, prepared, answerFiles, mixed } = context;
    if (outgoing === undefined) return WAITS.old;
    if (outgoing.person === null) {
      if (prepared === undefined || prepared.to?.writer === null) return WAITS.toOwner;
      // A reply to somebody of whom only the name was remembered.
      return prepared.to === null ? WAITS.newMessage : WAITS.old;
    }
    if (outgoing.secret) return WAITS.secret;
    if (mixed) return WAITS.mixed;
    if (parentId !== null && getForeignMessage(parentId)?.answerFirst) return WAITS.answerFirst;
    const set = answerFiles === undefined ? null : deps.files.view(answerFiles.key);
    if (set !== null && answerFiles!.kept.some((name) => !set.kept.some((file) => file.name === name))) return WAITS.fileMissing;
    if (set !== null && set.kept.some(({ link }) => link !== undefined)) return WAITS.link;
    if (autoOff === 'failed' && lastError === null) return WAITS.mayHaveArrived;
    return autoOff === 'limit' ? WAITS.limit(outgoing.person.name ?? 'this person') : null;
  }

  /** Why the message waits, whether or not there is a rule: a whole sentence for the card. Null when nothing keeps it. */
  function waits(record: ForeignMessageRecord): string | null {
    const reason = reasonOf(record);
    return reason === null ? null : `${reason} so it waits for you.`;
  }

  /** A countdown sends it, or will as soon as its files are loaded. */
  const willCount = (record: ForeignMessageRecord, rules?: readonly ForeignMessageRecipient[]): boolean =>
    deps.showFirst() && isOutgoing(record) && record.autoOff === null && ruleOf(record, rules) !== null && !isAutomaticPaused() && waits(record) === null;

  const countdown: OutgoingCountdown = {
    ruleOf,
    willCount,
    personOf,
    isOverLimit(record) {
      const person = personOf(record);
      return person !== null && countAutomaticMessagesFor(person, deps.now() - HOUR_MS) >= OUTGOING_PER_HOUR;
    },
    tellWaits: deps.tellWaits,
  };

  /** The last look. Null: the message may go out. */
  async function trouble(record: ForeignMessageRecord): Promise<string | null> {
    const door = deps.door(record.door);
    const rule = ruleOf(record);
    // Without them the claim gets nothing, because the next pass ends the countdown.
    return door === null || rule === null ? null : deps.lastLook.trouble(record, door, rule);
  }

  /** Switches it on for the person of a waiting message, in this place only. Null: it is on, and the message counts. */
  async function switchOn(record: ForeignMessageRecord, seconds: number): Promise<GateResult | null> {
    const person = record.context.outgoing?.person ?? null;
    if (person === null) return NO_CERTAIN_PERSON;
    const door = deps.door(record.door);
    if (door === null) return serviceOff(record);
    const ref = placeOf(record, door);
    if (ref === null) return PEOPLE_NOT_READ;
    let members: ForeignMessageRecipient['members'] = null;
    // A rule that is there keeps the members of its first day.
    if (ruleOf(record) === null) {
      try {
        members = await deps.lastLook.members(ref);
      } catch {
        return PEOPLE_NOT_READ;
      }
      if (getForeignMessage(record.id)?.status !== 'waiting') return DECIDED;
    }
    const isNew = putForeignMessageRecipient({
      id: deps.newId().replace(/^m-/, 'o-'), door: record.door, account: ref.installationId, placeKey: record.placeKey, placeLabel: record.placeLabel,
      personId: person.id, personName: person.name, seconds, sinceMs: deps.now(), members,
    });
    if (isNew) {
      const rule = ruleOf(record);
      for (const other of listLiveForeignMessages()) if (isOutgoing(other) && ruleOf(other)?.id === rule?.id) releaseForeignMessage(other.id);
    }
    deps.log(record.id, 'automatic_on');
    return null;
  }

  /** What the page gets of an outgoing message: whom it is for, why it waits, and its countdown. */
  function partOf(record: ForeignMessageRecord, rules?: readonly ForeignMessageRecipient[]): Pick<ToApproveEntry, 'outgoing' | 'automatic'> {
    if (!deps.showFirst() || !isOutgoing(record)) return {};
    const person = record.context.outgoing?.person ?? null;
    return {
      outgoing: { person: person === null ? null : { id: person.id, name: person.name }, waits: waits(record) },
      ...(person === null ? {} : { automatic: automaticOf(record, ruleOf(record, rules)) }),
    };
  }

  return { countdown, willCount, trouble, switchOn, partOf };
}
