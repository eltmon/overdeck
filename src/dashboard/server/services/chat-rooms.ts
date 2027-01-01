/**
 * PAN-8192: how a managed bot answers in a thread of a connected chat that Overdeck knows already. `chat-thread-relay.ts` posts the
 * answers of the threads' own work; this posts the result of a rule there, over the same records and the same client of the
 * provider. `managed-bots/automation-delivery.ts` decides whether and when.
 *
 * A thread is one of `chat-threads.ts`, so somebody allowed has asked Overdeck there. It is never another one than the one named: a
 * thread that is gone, or whose connection is, gets nothing, and nothing goes elsewhere.
 *
 * A provider registers here while it runs, like a tied channel does. Log lines carry neither a text nor a name.
 */
import type { IntegrationInstallView, IntegrationProvider, ManagedBotItemThreadDoor } from '@overdeck/contracts';

import type { ChatThreadRelayOptions } from './chat-thread-relay.js';
import { chatThreadRequester, type ChatThreadRecord, type ChatThreadStore } from './chat-threads.js';

export interface ChatRoom {
  readonly key: string;
  /** The person of its last start, as a managed bot knows them. */
  readonly requester: string;
  /** That person may still give Overdeck work from there. */
  readonly isRequesterAllowed: boolean;
  readonly projectKey: string | null;
  /** The issue or the conversation it has; null for none. */
  readonly about: string | null;
  readonly usedAtMs: number;
}

/** `off`: nobody may use Overdeck from this chat now. `later`: it cannot be looked up at the moment. */
export type ChatRoomFound = ChatRoom | 'gone' | 'off' | 'later';

/**
 * - `offline`: the provider is not reached, and nothing was sent. - `later`: it took nothing now. - `unsure`: it gave no answer, so
 *   the post may be there. - `refused`: it will not take it.
 */
export type ChatRoomSent = 'posted' | 'offline' | 'later' | 'unsure' | 'refused' | 'gone' | 'off';

/** `too-large`: it takes no file of this size. */
export type ChatRoomFileSent = ChatRoomSent | 'too-large';

export interface ChatRoomPost {
  /** The same for every try to send this answer. */
  readonly id: string;
  readonly markdown: string;
}

/** A file for a thread. `words` stand beside it where the provider has room for them, and `holds` finds them. */
export interface ChatRoomFile {
  readonly id: string;
  readonly name: string;
  readonly bytes: Buffer;
  readonly words: string;
}

export interface ChatRoomPort {
  /** Looks the thread up, and keeps one that is in use from being forgotten. */
  find(key: string): Promise<ChatRoomFound>;
  /** The threads somebody can choose, last used first. */
  list(): Promise<ChatRoom[]>;
  /** Where the thread is, in words. */
  label(key: string): Promise<string>;
  send(key: string, post: ChatRoomPost): Promise<ChatRoomSent>;
  sendFile(key: string, file: ChatRoomFile): Promise<ChatRoomFileSent>;
  /** Whether an answer that names `mark` stands in the thread. Rejects when nobody can tell. Null: a post with the same id is never made twice. */
  readonly holds: ((key: string, mark: string, sinceMs: number) => Promise<boolean>) | null;
}

export type ChatRoomInstall = Pick<IntegrationInstallView, 'status' | 'installer' | 'allowlist'>;

export interface ChatRoomOptions<R extends ChatThreadRecord> extends Pick<ChatThreadRelayOptions<R>, 'post' | 'notReached' | 'isTransient' | 'safeAnswer' | 'resting' | 'enabled'> {
  readonly door: ManagedBotItemThreadDoor;
  readonly store: Pick<ChatThreadStore<R>, 'get' | 'find' | 'update'>;
  /** `IntegrationInstalls`, or the connections of a bot that Overdeck reaches without overdeck.ai (PAN-8195). */
  readonly installs: { get(door: IntegrationProvider, installationId: string): Promise<ChatRoomInstall | null> };
  labelOf(record: R): Promise<string>;
  /** Stops at `signal`. */
  postFile(record: R, file: ChatRoomFile, signal: AbortSignal): Promise<void>;
  /** The request may have arrived. */
  isUnsure(error: unknown): boolean;
  isTooLarge?(error: unknown): boolean;
  /** Absent: a post with the same id is never made twice. */
  holds?(record: R, mark: string, sinceMs: number): Promise<boolean>;
  now?(): number;
}

const DAY_MS = 86_400_000;
/** How long one file may take. */
const FILE_MS = 120_000;

export function makeChatRooms<R extends ChatThreadRecord>(options: ChatRoomOptions<R>): ChatRoomPort {
  const { door, store, now = Date.now } = options;
  const installOf = (installationId: string): Promise<ChatRoomInstall | null> => options.installs.get(door as IntegrationProvider, installationId);

  const roomOf = (record: R, { installer, allowlist }: ChatRoomInstall): ChatRoom => ({
    key: record.key, requester: chatThreadRequester(door, record), isRequesterAllowed: [installer, ...allowlist].some(({ id }) => id === record.requestedBy),
    projectKey: record.projectKey, about: record.issue?.issueId ?? null, usedAtMs: record.updatedAt,
  });

  /** The thread while its connection is there. */
  async function look(key: string): Promise<{ record: R; room: ChatRoom } | 'gone' | 'off' | 'later'> {
    if (!(await options.enabled())) return 'off';
    const record = await store.get(key);
    if (record === null) return 'gone';
    try {
      const install = await installOf(record.installationId);
      return install?.status === 'active' ? { record, room: roomOf(record, install) } : 'gone';
    } catch {
      return 'later';
    }
  }

  async function sendBy(key: string, post: (record: R) => Promise<void>, isLate = () => false): Promise<ChatRoomSent> {
    if (options.resting()) return 'offline';
    const found = await look(key);
    if (typeof found === 'string') return found === 'later' ? 'offline' : found;
    try {
      await post(found.record);
      return 'posted';
    } catch (error) {
      // What was on its way when the time was up can still arrive.
      if (isLate() || options.isUnsure(error)) return 'unsure';
      return options.notReached(error) ? 'offline' : options.isTransient(error) ? 'later' : 'refused';
    }
  }

  return {
    async find(key) {
      const found = await look(key);
      if (typeof found === 'string') return found;
      // Records without work go after 30 days; the thread of a rule that runs once a month has to stay.
      if (now() - found.record.updatedAt > DAY_MS) await store.update(key, (current) => current && { ...current }, now());
      return found.room;
    },

    async list() {
      if (!(await options.enabled())) return [];
      const rooms = await Promise.all((await store.find(() => true)).map(async (record) => {
        const install = await installOf(record.installationId).catch(() => null);
        return install?.status === 'active' ? [roomOf(record, install)] : [];
      }));
      return rooms.flat().sort((a, b) => b.usedAtMs - a.usedAtMs);
    },

    async label(key) {
      const record = await store.get(key);
      return record === null ? 'a thread' : options.labelOf(record);
    },

    send: (key, { id, markdown }) => sendBy(key, (record) => options.post(record, { what: id, markdown: options.safeAnswer(markdown) })),

    async sendFile(key, file) {
      // Not `AbortSignal.timeout`, which the fake timers of a test do not move.
      const late = new AbortController();
      let isTooLarge = false;
      const sent = await sendBy(key, async (record) => {
        const timer = setTimeout(() => late.abort(new Error('the file took longer than 2 minutes')), FILE_MS);
        try {
          await options.postFile(record, file, late.signal);
        } catch (error) {
          isTooLarge = options.isTooLarge?.(error) === true;
          throw error;
        } finally {
          clearTimeout(timer);
        }
      }, () => late.signal.aborted);
      return sent === 'refused' && isTooLarge ? 'too-large' : sent;
    },

    holds: options.holds ? async (key, mark, sinceMs) => {
      const record = await store.get(key);
      return record !== null && options.holds!(record, mark, sinceMs);
    } : null,
  };
}

/** The rooms of each provider that runs in this process. */
const ports = new Map<ManagedBotItemThreadDoor, ChatRoomPort>();

/** Returns the function that takes the provider out again. */
export function registerChatRooms(door: ManagedBotItemThreadDoor, port: ChatRoomPort): () => void {
  ports.set(door, port);
  return () => {
    if (ports.get(door) === port) ports.delete(door);
  };
}

export const chatRoomsOf = (door: ManagedBotItemThreadDoor): ChatRoomPort | null => ports.get(door) ?? null;
