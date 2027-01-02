/**
 * The answers that the approval gate keeps for the owner without their wish to see them first, and how one with files
 * goes out after they pressed Send (PAN-8250). Only the gate sends.
 *
 * The files go first and the text after them, so no text promises a file that did not come. What arrived is noted
 * for each file, and a second Send posts only the others. A file that was kept for the answer and does not go is
 * named in the text. A place whose service does not allow files is remembered for 7 days.
 *
 * The log carries ids and outcomes only, never a name of a file.
 */
import type { MessageService } from '@overdeck/contracts';

import { type ForeignMessageRecord, getForeignMessageSetting, setForeignMessageFiles, setForeignMessageSetting } from '../../../lib/overdeck/foreign-message-records.js';
import { withNotSent } from './chat-file-lines.js';
import type { ChatFiles, ChatFileSet } from './chat-files.js';

/** How long the files of an answer may take in all. With the text after them it stays below `DELIVERY_OVERDUE_MS`. */
export const FILES_SEND_MS = 120_000;
/** How long conversations hear that a place takes no files, after its service refused one. */
export const FILES_REFUSED_MS = 7 * 24 * 3_600_000;

/** Whose question a kept answer belongs to: an approved message, or one of the owner. */
export type AnswerSource =
  | { readonly entryId: string }
  | {
      readonly door: MessageService;
      readonly payload: unknown;
      readonly writer: { readonly id: string; readonly name: string | null };
      readonly place: { readonly key: string; readonly label: string };
      readonly threadKey: string;
      readonly conversation: string;
    };

/** Why an answer is kept without the wish to see it first. */
export interface KeptAnswer {
  /** Something else spoke in its turn. */
  readonly mixed?: true;
  /** Its text, or a file that was left out, had something that looks like a secret (PAN-8410). */
  readonly secret?: true;
  readonly files?: ForeignMessageRecord['context']['answerFiles'];
  /** The conversation that wrote it (PAN-8465). */
  readonly conversation?: string;
}

export interface AnswerFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Buffer;
}

/** How a door posts files: it calls `arrived` once for each one that the place has, and stops at `signal` with its reason. */
export interface PostFilesHow {
  arrived(name: string): void;
  readonly signal: AbortSignal;
}

/** The service does not let Overdeck send files. `sentence` is for the owner, `forPlace`: it holds for this place. */
export class AnswerFilesRefused extends Error {
  constructor(sentence: string, readonly forPlace: boolean) {
    super(sentence);
    this.name = 'AnswerFilesRefused';
  }
}

/** Where one answer goes. */
export interface AnswerDoor {
  postText(text: string): Promise<void>;
  /** Null where the service takes no files. */
  readonly postFiles: ((files: readonly AnswerFile[], how: PostFilesHow) => Promise<void>) | null;
}

export interface AnswerFileSenderDeps {
  readonly files: Pick<ChatFiles, 'view' | 'read'>;
  now(): number;
  log(id: string, outcome: string): void;
}

const refusedKey = (door: string, placeKey: string): string => `files_refused:${door}:${placeKey}`;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const asSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export function makeAnswerFileSender(deps: AnswerFileSenderDeps) {
  /** Posts these files, as the owner saw them. Null when all of them arrived, else the reason. */
  async function postFiles({ id, door: name, placeKey }: ForeignMessageRecord, key: string, door: AnswerDoor, files: ChatFileSet['kept'], arrived: (name: string) => void): Promise<string | null> {
    if (files.length === 0) return null;
    if (door.postFiles === null) return 'this service takes no files.';
    const loaded: AnswerFile[] = [];
    for (const file of files) {
      const bytes = await deps.files.read(key, file.n);
      if (bytes === null) return `${file.name} is not on this computer any more.`;
      loaded.push({ name: file.name, type: file.type, bytes });
    }
    // Not `AbortSignal.timeout`, which the fake timers of a test do not move.
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error('the files took longer than 2 minutes')), FILES_SEND_MS);
    try {
      await door.postFiles(loaded, {
        signal: late.signal,
        arrived(file) {
          arrived(file);
          setForeignMessageSetting(refusedKey(name, placeKey), '0');
        },
      });
      return null;
    } catch (error) {
      deps.log(id, error instanceof AnswerFilesRefused ? 'files_refused' : 'files_not_sent');
      if (error instanceof AnswerFilesRefused && error.forPlace) setForeignMessageSetting(refusedKey(name, placeKey), String(deps.now()));
      return messageOf(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Null when the whole answer arrived, else what the owner reads. */
  async function send(
    record: ForeignMessageRecord,
    answerFiles: NonNullable<ForeignMessageRecord['context']['answerFiles']>,
    door: AnswerDoor,
    as: { readonly text: string; readonly withFiles: boolean },
  ): Promise<string | null> {
    const { kept, left } = deps.files.view(answerFiles.key) ?? { kept: [], left: [] };
    // An earlier try may have brought some of them.
    const arrived = new Set(record.passedOn?.kept);
    const missing = (): string[] => answerFiles.kept.filter((name) => !arrived.has(name));
    const note = (): void => setForeignMessageFiles(record.id, {
      kept: [...arrived],
      left: [...left.filter(({ name }) => !arrived.has(name)), ...missing().filter((name) => !left.some((file) => file.name === name)).map((name) => ({ name, why: 'not_approved' as const }))],
    });
    if (as.withFiles) {
      const trouble = await postFiles(record, answerFiles.key, door, kept.filter(({ name }) => !arrived.has(name)), (name) => {
        arrived.add(name);
        note();
      });
      if (trouble !== null) {
        const here = arrived.size === 0 ? '' : ` ${arrived.size === 1 ? 'This file' : 'These files'} arrived: ${[...arrived].join(', ')}.`;
        return `Not sent: ${asSentence(trouble)}${here} Try again, or press Send without the files.`;
      }
    }
    try {
      await door.postText(withNotSent(as.text, missing(), record.context.prepared ? 'message' : 'answer'));
    } catch (error) {
      if (arrived.size > 0) deps.log(record.id, 'text_not_sent');
      return arrived.size > 0 && missing().length === 0 ? 'The files arrived, but the text did not. Press Send to send the text.' : `Not sent: ${messageOf(error)}`;
    }
    note();
    return null;
  }

  /** The service refused files in this place in the last 7 days, and none has arrived since. */
  function refuses(door: string, placeKey: string): boolean {
    return deps.now() - Number(getForeignMessageSetting(refusedKey(door, placeKey)) ?? 0) < FILES_REFUSED_MS;
  }

  return { send, refuses };
}
