/**
 * The questions and permission requests of the work that Google Chat started (PAN-7719 WI-3, WI-4):
 * `chat-ask-watch.ts` sends and closes them, `chat-asks.ts` takes the answers, and this file says where
 * their cards are.
 *
 * - Work that started in a direct message asks there, in a new message. Work that started in a space asks
 *   in the starter's direct messages with the app, or, when there are none or Google refuses the post for
 *   good, in the thread of the work, as a message that only the starter sees (D-2).
 * - The id of a post comes from the ask's id, so a second try after a crash posts nothing twice, and an
 *   update finds the card. A click counts only in the space of the ask's card (D-3).
 *
 * The file is `${OVERDECK_HOME}/integrations/google-chat-asks.json`. Log lines are
 * `[google-chat-ask] <ask id> <outcome>`: never a text or a name.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';
import { createChatAskSources, type ChatAskSources } from './chat-ask-sources.js';
import { ChatAskStore, type ChatAskRecord } from './chat-ask-store.js';
import { ChatAskWatch, type ChatAskSendPort, tiedThreadKey } from './chat-ask-watch.js';
import { ChatAsks, type ChatAskAnswerPort, type ChatAskEvent, type ChatAsksDeps } from './chat-asks.js';
import type { TiedWork } from './chat-ties.js';
import { isGoogleChatOffline, isGoogleChatTransient, POST_PATIENCE_MS, type GoogleChatApi } from './google-chat-api.js';
import { askCard } from './google-chat-ask-card.js';
import { GOOGLE_CHAT_NAME, GOOGLE_CHAT_TEXT } from './google-chat-request.js';
import { safeGoogleChatText } from './google-chat-text.js';
import type { GoogleChatThreadRecord } from './google-chat-threads.js';
import type { IntegrationInstalls } from './integration-installs.js';

export const GOOGLE_CHAT_ASKS_FILENAME = 'integrations/google-chat-asks.json';
const PROVIDER = 'google-chat';
const LOG_TAG = 'google-chat-ask';

/** `installationId` is the connection, and `person` a Google person id. Spaces and threads are bare ids. */
export interface GoogleChatAskRecord extends ChatAskRecord {
  /** `direct`: the work started in the person's direct messages with the app. */
  readonly thread: { readonly key: string; readonly space: string; readonly thread: string | null; readonly direct: boolean };
  /** Where the card is. `viewer` is set when only that person sees it. */
  readonly dm: { readonly space: string; readonly thread: string | null; readonly viewer: string | null } | null;
}

/** One click, and where it was made. */
export interface GoogleChatAskEvent extends ChatAskEvent {
  readonly eventId: string;
  readonly space: string;
  readonly thread: string | null;
  readonly direct: boolean;
}

export type GoogleChatAskWatch = ChatAskWatch<GoogleChatAskRecord, GoogleChatThreadRecord>;

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** Undefined when the value has the wrong shape. Built anew, so no unknown field is kept. */
function dmOf(value: unknown): GoogleChatAskRecord['dm'] | undefined {
  if (value === null) return null;
  const { space, thread, viewer } = fieldsOf(value);
  return isText(space) && isTextOrNull(thread) && isTextOrNull(viewer) ? { space, thread, viewer } : undefined;
}

export class GoogleChatAskStore extends ChatAskStore<GoogleChatAskRecord> {
  constructor(path: () => string = () => join(getOverdeckHome(), GOOGLE_CHAT_ASKS_FILENAME)) {
    super({
      path,
      logTag: LOG_TAG,
      read(shared, raw) {
        const { key, space, thread, direct } = fieldsOf(raw.thread);
        const dm = dmOf(raw.dm);
        if (!isText(key) || !isText(space) || !isTextOrNull(thread) || typeof direct !== 'boolean' || dm === undefined) return null;
        return { ...shared, thread: { key, space, thread, direct }, dm };
      },
    });
  }
}

type AskApi = Pick<GoogleChatApi, 'post' | 'postCard' | 'updateCard' | 'direct'>;

const PATIENCE = { patienceMs: POST_PATIENCE_MS };

/** The card of an ask, under the one name that its post and every update share. */
function cardPost(ask: GoogleChatAskRecord, view: Parameters<typeof askCard>[1]): Parameters<AskApi['postCard']>[2] {
  return { key: `ask:${ask.id}`, what: 'card', card: askCard(ask.id, view) };
}

function mayPass(error: unknown): boolean {
  return isGoogleChatTransient(error) || isGoogleChatOffline(error);
}

function sendPort(api: AskApi): ChatAskSendPort<GoogleChatAskRecord, GoogleChatThreadRecord> {
  /** The card in the direct messages of the ask's person; null when they have none or it is refused for good. */
  async function sendDirect(ask: GoogleChatAskRecord, post: ReturnType<typeof cardPost>): Promise<GoogleChatAskRecord['dm']> {
    try {
      const space = await api.direct(ask.installationId, ask.person);
      return space === null ? null : { space, thread: await api.postCard(ask.installationId, { space, thread: null, viewer: null }, post), viewer: null };
    } catch (error) {
      if (mayPass(error)) throw error;
      return null;
    }
  }

  return {
    provider: PROVIDER,
    logTag: LOG_TAG,
    newRecord: (shared, { key, space, threads, direct }) => ({ ...shared, thread: { key, space, thread: threads.at(-1) ?? null, direct }, dm: null }),
    tiedRecord: (shared, work) => ({ ...shared, thread: { key: tiedThreadKey(work), space: work.place, thread: work.thread, direct: false }, dm: null }),
    inDirect: ({ thread, startedByOther }) => thread.direct && !startedByOther,
    async send(ask, view) {
      const { installationId, person, thread: work } = ask;
      const post = cardPost(ask, view);
      if (work.direct && !ask.startedByOther) return { space: work.space, thread: await api.postCard(installationId, { space: work.space, thread: null, viewer: null }, post), viewer: null };
      const sent = await sendDirect(ask, post);
      if (sent !== null) return sent;
      // The writer's own direct message: the card must not be there.
      if (work.direct) throw new Error('the owner has no direct message with the app');
      const thread = await api.postCard(installationId, { space: work.space, thread: work.thread, viewer: person }, post);
      return { space: work.space, thread: thread ?? work.thread, viewer: person };
    },
    postLine: ({ id, installationId, thread: { space, thread } }, post) =>
      api.post(installationId, { space, thread, viewer: null }, { key: `ask:${id}`, what: 'line', markdown: 'markdown' in post ? safeGoogleChatText(post.markdown) : post.text }),
    isTransient: isGoogleChatTransient,
    notReached: isGoogleChatOffline,
  };
}

function answerPort(api: AskApi): ChatAskAnswerPort<GoogleChatAskEvent, GoogleChatAskRecord> {
  return {
    provider: PROVIDER,
    logTag: LOG_TAG,
    texts: GOOGLE_CHAT_TEXT,
    isAt: (ask, event) => ask.installationId === event.installationId && ask.dm?.space === event.space,
    async update(ask, view) {
      // The watch repeats the update of a closed ask, and nobody repeats any other.
      if (ask.dm !== null) await api.updateCard(ask.installationId, ask.dm.space, cardPost(ask, view), view.kind === 'closed' ? {} : PATIENCE);
    },
    /** A direct message has nobody else, and takes a normal post. */
    tell: ({ installationId, eventId, space, thread, direct, requester }, text, outcome) =>
      api.post(installationId, { space, thread, viewer: direct ? null : requester }, { key: 'ask', what: `${eventId}:${outcome}`, markdown: text }, PATIENCE),
    isTransient: mayPass,
  };
}

type AnswerDeps = Omit<ChatAsksDeps<GoogleChatAskEvent, GoogleChatAskRecord>, 'store' | 'port'> & { readonly store: GoogleChatAskStore; readonly api: AskApi };

export class GoogleChatAsks extends ChatAsks<GoogleChatAskEvent, GoogleChatAskRecord> {
  private readonly records: GoogleChatAskStore;

  constructor({ api, ...deps }: AnswerDeps) {
    super({ ...deps, port: answerPort(api) });
    this.records = deps.store;
  }

  /** Does the thread belong to a card that still waits for its answer? */
  async hasOpenCard({ installationId, space, thread }: Pick<GoogleChatAskEvent, 'installationId' | 'space' | 'thread'>): Promise<boolean> {
    if (thread === null) return false;
    return (await this.records.all()).some((ask) => ask.state !== 'closed' && ask.installationId === installationId && ask.dm?.space === space && ask.dm.thread === thread);
  }
}

export interface GoogleChatAsksDeps {
  readonly api: AskApi;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly store?: GoogleChatAskStore;
  readonly sources?: ChatAskSources;
  /** The conversations that spaces are connected to (PAN-8481). */
  readonly tied?: () => Promise<readonly TiedWork[]>;
  readonly showsQuestions?: () => boolean;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly log?: (line: string) => void;
}

/** The answers and the watch, over one record store. */
export function createGoogleChatAsks({
  api,
  installs,
  store = new GoogleChatAskStore(),
  sources = createChatAskSources(GOOGLE_CHAT_NAME.label),
  tied,
  showsQuestions,
  now = Date.now,
  newId = randomUUID,
  log = (line) => console.info(line),
}: GoogleChatAsksDeps): { readonly asks: GoogleChatAsks; readonly watch: GoogleChatAskWatch } {
  const shared = { store, installs, sources, now, log };
  const asks = new GoogleChatAsks({ ...shared, api });
  return { asks, watch: new ChatAskWatch({ ...shared, asks, port: sendPort(api), tied, showsQuestions, newId }) };
}
