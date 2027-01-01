/**
 * The last look at a message of Overdeck before its countdown sends it (PAN-8410). Nobody may have read the message, so
 * what the owner would notice has to be checked here, and whatever cannot be checked keeps the message waiting.
 *
 * 1. The person is still on the owner's list.
 * 2. Nobody from outside the organization joined the place since the owner switched this on. Whoever was there then is
 *    what the owner said yes to. Google Chat does not tell who is from outside.
 * 3. Each file is the one that the conversation named: the copy, which is what goes out, and the file on this computer.
 *    One that is gone counts as changed.
 *
 * It runs before the entry is claimed, so "Wait for me" works while it looks. Nothing here sends, changes or logs.
 */
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

import { CHAT_FILE_LIMITS } from '@overdeck/contracts';

import type { ChatPlaceRef } from '../../../lib/overdeck/chat-place-records.js';
import type { ForeignMessageRecord } from '../../../lib/overdeck/foreign-message-records.js';
import { readFileInside } from '../../../lib/read-inside.js';
import { settleWithin } from '../../../lib/time-limit.js';
import type { ChatFiles } from './chat-files.js';

/** How long one look may take in all. */
export const LAST_LOOK_MS = 30_000;

/** The place has more members than Overdeck reads. */
export class PlaceTooBig extends Error {
  constructor() {
    super('the place has more than 2,000 members');
    this.name = 'PlaceTooBig';
  }
}

export interface PlacePeople {
  /** The ids of everybody there; null: the service does not tell who is from outside. Throws when it cannot be read, `PlaceTooBig` above 2,000. */
  members(ref: ChatPlaceRef): Promise<readonly string[] | null>;
  isOutside(ref: ChatPlaceRef, personId: string): Promise<boolean>;
}

/** What the owner chose: this person, with these members in the place. */
export interface ChosenPerson {
  readonly personId: string;
  /** Null where the service does not tell. */
  readonly members: readonly string[] | null;
}

export interface LastLookDeps {
  readonly people: PlacePeople;
  readonly files: Pick<ChatFiles, 'view' | 'read'>;
}

/** What the look needs of a door of the gate. */
export interface LastLookDoor {
  account(payload: unknown): string;
  /** Is this person on the owner's list? Absent where no message goes out by itself. */
  allows?(payload: unknown, personId: string): Promise<boolean>;
}

const NOT_SENT = {
  notAllowed: (person: string) => `Not sent: ${person} is not on your list any more.`,
  outsider: (place: string) =>
    `Not sent: somebody from outside your organization joined ${place} after you switched this on. Look who is there. To let messages go out again, switch it off and on.`,
  tooBig: (place: string) => `Not sent: ${place} has more than 2,000 members, and Overdeck cannot check so many.`,
  notRead: (place: string) => `Not sent: Overdeck could not check who can read ${place} now.`,
  fileChanged: (file: string) => `Not sent: ${file} changed on the computer after the conversation named it. The card shows it as it was.`,
} as const;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** The place of an entry; null for a service without channels or spaces. */
export function placeOf({ door: provider, payload, placeKey: place }: Pick<ForeignMessageRecord, 'door' | 'payload' | 'placeKey'>, door: Pick<LastLookDoor, 'account'>): ChatPlaceRef | null {
  return provider === 'slack' || provider === 'google-chat' ? { provider, installationId: door.account(payload), place } : null;
}

export function makeLastLook({ people, files }: LastLookDeps) {
  const inTime = <T>(work: Promise<T>): Promise<T> => settleWithin(work, LAST_LOOK_MS, () => new Error('the last look took too long'));

  async function hasNewOutsider(ref: ChatPlaceRef, before: ChosenPerson['members']): Promise<boolean> {
    const now = await people.members(ref);
    const known = new Set(before);
    for (const id of now ?? []) if (!known.has(id) && (await people.isOutside(ref, id))) return true;
    return false;
  }

  /** The name of the first file that is not what the conversation named. */
  async function changedFile({ context: { answerFiles } }: ForeignMessageRecord): Promise<string | null> {
    if (answerFiles === undefined) return null;
    const copies = files.view(answerFiles.key)?.kept ?? [];
    for (const name of answerFiles.kept) {
      const source = answerFiles.sources?.find((one) => one.name === name);
      const copy = copies.find((one) => one.name === name);
      if (source === undefined || copy === undefined) return name;
      const copied = await files.read(answerFiles.key, copy.n);
      if (copied === null || sha256(copied) !== source.sha256) return name;
      const onDisk = await readFileInside(source.path, [dirname(source.path)], CHAT_FILE_LIMITS.fileBytes);
      if (!onDisk.ok || sha256(onDisk.bytes) !== source.sha256) return name;
    }
    return null;
  }

  async function look(record: ForeignMessageRecord, door: LastLookDoor, rule: ChosenPerson): Promise<string | null> {
    const { payload, placeLabel, context } = record;
    const ref = placeOf(record, door);
    if (ref === null || door.allows === undefined) return NOT_SENT.notRead(placeLabel);
    if (!(await door.allows(payload, rule.personId))) return NOT_SENT.notAllowed(context.outgoing?.person?.name ?? 'This person');
    if (await hasNewOutsider(ref, rule.members)) return NOT_SENT.outsider(placeLabel);
    const changed = await changedFile(record);
    return changed === null ? null : NOT_SENT.fileChanged(changed);
  }

  return {
    /** The name of the first kept file that is not what the conversation named; null: all are. */
    changedFile,
    /** Who is in the place now, for the moment when the owner switches it on. Throws like `PlacePeople.members`, and after 30 seconds. */
    members: (ref: ChatPlaceRef): Promise<readonly string[] | null> => inTime(people.members(ref)),
    /** Why the message may not go out now, as a whole sentence for the owner; null: it may. Never rejects. */
    trouble: (record: ForeignMessageRecord, door: LastLookDoor, rule: ChosenPerson): Promise<string | null> =>
      inTime(look(record, door, rule)).catch((error: unknown) => (error instanceof PlaceTooBig ? NOT_SENT.tooBig : NOT_SENT.notRead)(record.placeLabel)),
  };
}

export type LastLook = ReturnType<typeof makeLastLook>;
