/**
 * The Google Chat records (PAN-7718 WI-4): `chat-threads.ts` with the space and the threads.
 *
 * - In a space, one record per thread (D-5).
 * - In a direct message, one record per message that started work (D-6). Many direct messages have no
 *   threads, so with a key per thread the first issue would block every other one.
 *
 * Posts go to the last of `threads`. The file is `${OVERDECK_HOME}/integrations/google-chat-threads.json`.
 */
import { join } from 'node:path';

import { googleChatThreadKey } from '@overdeck/contracts';

import { getOverdeckHome } from '../../../lib/paths.js';
import { ChatThreadStore, type ChatThreadRecord } from './chat-threads.js';

export const GOOGLE_CHAT_THREADS_FILENAME = 'integrations/google-chat-threads.json';
/** How many threads of a direct message one record knows. */
export const GOOGLE_CHAT_RECORD_THREADS_MAX = 20;

/** `installationId` is the connection: the Google id of the person whose machine this is. */
export interface GoogleChatThreadRecord extends ChatThreadRecord {
  /** Bare ids, as in `GoogleChatInbound`. */
  readonly space: string;
  readonly direct: boolean;
  /** Newest last, at most 20. In a space there is one, or none when the space has no threads. */
  readonly threads: readonly string[];
  /** When the last message reached the record. The relay's writes change `updatedAt`, so that cannot tell. */
  readonly askedAt: number;
}

/** `<connection>|<thread key>`; null for ids that are not Google's. */
export function spaceRecordKey(installationId: string, space: string, thread: string | null): string | null {
  const key = googleChatThreadKey(space, thread);
  return key === null ? null : `${installationId}|${key}`;
}

/** A thread key starts with a digit, so the two kinds of key never meet. */
export function directRecordKey(installationId: string, space: string, messageId: string): string {
  return `${installationId}|dm-${space}-${messageId}`;
}

/** The record's threads after a message in `thread`. */
export function threadsWith(threads: readonly string[], thread: string | null): readonly string[] {
  return thread === null ? threads : [...threads.filter((known) => known !== thread), thread].slice(-GOOGLE_CHAT_RECORD_THREADS_MAX);
}

function isThreads(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= GOOGLE_CHAT_RECORD_THREADS_MAX && value.every((thread) => typeof thread === 'string' && thread !== '');
}

export class GoogleChatThreadStore extends ChatThreadStore<GoogleChatThreadRecord> {
  constructor(path: () => string = () => join(getOverdeckHome(), GOOGLE_CHAT_THREADS_FILENAME)) {
    super({
      path,
      logTag: 'google-chat-agent',
      read(shared, { space, direct, threads, askedAt }) {
        if (typeof space !== 'string' || typeof direct !== 'boolean' || !isThreads(threads) || typeof askedAt !== 'number') return null;
        const { installationId } = shared;
        if (direct && !shared.key.startsWith(directRecordKey(installationId, space, ''))) return null;
        const key = direct ? shared.key : spaceRecordKey(installationId, space, threads.at(-1) ?? null);
        return key === null ? null : { ...shared, key, space, direct, threads, askedAt };
      },
    });
  }
}
