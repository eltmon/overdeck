/**
 * The Google Chat relay (PAN-7718 WI-5): `chat-thread-relay.ts` over the Google Chat records, with the
 * questions and permission requests of `google-chat-asks.ts` (PAN-7719). It posts pull requests, results
 * and answers in the last thread that a record knows.
 *
 * A pass is skipped while the overdeck.ai directory is offline, because every post goes through it. A
 * post that is told to try later waits for the next pass (D-13). Log lines are
 * `[google-chat-relay] <thread key> <outcome>`.
 */
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { approvalGate } from './approval-gate.js';
import type { ReactionPort } from './chat-reactions.js';
import { type ChatRoomPort, makeChatRooms } from './chat-rooms.js';
import { startChatThreadRelay, type ChatRelayAsks, type ChatThreadRelay, type ChatThreadRelayOptions } from './chat-thread-relay.js';
import type { ChatStatusPost } from './chat-status-line.js';
import type { ChatTiePort } from './chat-tie-runner.js';
import { GoogleChatPostError, isGoogleChatOffline, isGoogleChatTransient, loadGoogleChatFile, type GoogleChatApi, type GoogleChatCallOptions, type GoogleChatPostReason } from './google-chat-api.js';
import { GOOGLE_CHAT_NAME, GOOGLE_CHAT_TEXT } from './google-chat-request.js';
import { safeGoogleChatText } from './google-chat-text.js';
import { TIE_HOW_TO_ANSWER } from './chat-tie-text.js';
import type { GoogleChatThreadRecord, GoogleChatThreadStore } from './google-chat-threads.js';
import type { IntegrationInstalls } from './integration-installs.js';

export interface GoogleChatRelayDeps extends Pick<ChatThreadRelayOptions<GoogleChatThreadRecord>, 'store' | 'isStarting' | 'derivedState' | 'activity' | 'recentMessages' | 'now' | 'log'> {
  readonly api: Pick<GoogleChatApi, 'isOnline' | 'post'>;
  /** The questions and permission requests of the records' work. */
  readonly asks: ChatRelayAsks<GoogleChatThreadRecord>;
  /** Default: the approval gate. */
  readonly holdAnswer?: ChatThreadRelayOptions<GoogleChatThreadRecord>['holdAnswer'];
  readonly enabled?: () => Promise<boolean>;
}

/** What a post to Google Chat can meet, for the relay and for the tied spaces. */
function posting(api: Pick<GoogleChatApi, 'isOnline'>) {
  return {
    notReached: isGoogleChatOffline,
    isTransient: isGoogleChatTransient,
    safeAnswer: safeGoogleChatText,
    resting: () => !api.isOnline(),
    enabled: async () => (await loadConfigNoMigration()).config.integrations.googleChat.delegation,
  };
}

/** What the post id of a status line follows from, with the line's key. Before PAN-8484 a record had this word in place of the key. */
const STATUS = 'status';

/** How the status line of a question is posted in its thread and deleted there (PAN-8249). */
export function googleChatStatusPost(
  api: Pick<GoogleChatApi, 'post' | 'deleteText'>,
  { installationId, space, thread, eventId }: { readonly installationId: string; readonly space: string; readonly thread: string | null; readonly eventId: string },
  options?: GoogleChatCallOptions,
): ChatStatusPost {
  const first = `${STATUS}|${eventId}`;
  return {
    post: async (text, nth) => {
      // Google may refuse the id of a deleted message.
      const key = nth === 0 ? first : `${first}|${nth}`;
      await api.post(installationId, { space, thread, viewer: null }, { key, what: STATUS, markdown: text }, options);
      return key;
    },
    remove: (ref) => api.deleteText(installationId, space, { key: ref === STATUS ? first : ref, what: STATUS }),
    mayRetry: (error) => isGoogleChatTransient(error) || isGoogleChatOffline(error),
  };
}

/** Google refuses the reactions of our app today, and an older Worker answers nothing: then no call is made for a day. */
export const REACTIONS_REST_MS = 24 * 3_600_000;
/** These say nothing about reactions. */
const NO_REST: readonly GoogleChatPostReason[] = ['try_later', 'offline', 'unknown_space', 'not_allowed'];

/** How a message of a person gets 👀 and 👍 (PAN-8485). Its event id is `msg:<space>:<message>`. */
export function googleChatReactionPort(api: Pick<GoogleChatApi, 'react'>, now: () => number = Date.now): ReactionPort {
  let restsUntil = 0;
  return {
    async react({ installationId, eventId }, step) {
      const [, space, message] = eventId.split(':');
      if (!space || !message) throw new Error('not the event id of a Google Chat message');
      if (now() < restsUntil) return;
      try {
        await api.react(installationId, space, message, step);
      } catch (error) {
        if (!(error instanceof GoogleChatPostError && NO_REST.includes(error.reason))) restsUntil = now() + REACTIONS_REST_MS;
        throw error;
      }
    },
  };
}

/** How the tied spaces are posted to (PAN-7880). */
export function googleChatTiePort(api: Pick<GoogleChatApi, 'isOnline' | 'post' | 'deleteText' | 'file'>): ChatTiePort {
  return {
    ...posting(api),
    name: GOOGLE_CHAT_NAME,
    // A typed name is no mention in a space, and nobody is told (PAN-8019).
    answerHint: TIE_HOW_TO_ANSWER,
    post: ({ installationId, place, thread, messageId }, post) =>
      api.post(installationId, { space: place, thread, viewer: null }, { key: `tie|${messageId}`, what: post.what, markdown: 'markdown' in post ? post.markdown : post.text }),
    statusPost: ({ installationId, place, thread, eventId }) => googleChatStatusPost(api, { installationId, space: place, thread, eventId }),
    loadFile: ({ installationId, place }, { ref }) => loadGoogleChatFile(api, installationId, place, ref),
  };
}

/** How a managed bot answers in a thread, for a rule (PAN-8192) or for a person who asked it there (PAN-8194). Google makes no second post with the same id. */
export function googleChatRooms({ api, store, installs, now }: {
  readonly api: Pick<GoogleChatApi, 'isOnline' | 'post' | 'postFile'>;
  readonly store: GoogleChatThreadStore;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly now?: () => number;
}): ChatRoomPort {
  return makeChatRooms<GoogleChatThreadRecord>({
    ...posting(api),
    door: 'google-chat',
    store,
    installs,
    now,
    post: ({ key, installationId, space, threads }, post) =>
      api.post(installationId, { space, thread: threads.at(-1) ?? null, viewer: null }, { key, what: post.what, markdown: 'markdown' in post ? post.markdown : post.text }),
    postFile: ({ key, installationId, space, threads }, { id, name, bytes }, signal) =>
      api.postFile(installationId, { space, thread: threads.at(-1) ?? null, viewer: null }, { key, what: id, name, bytes }, { signal }),
    isUnsure: (error) => error instanceof GoogleChatPostError && (error.reason === 'timeout' || error.reason === 'upstream_unavailable'),
    labelOf: async ({ direct }) => (direct ? 'a direct message in Google Chat' : 'a Google Chat space'),
  });
}

export function startGoogleChatRelay({ api, enabled, holdAnswer = approvalGate.holdAnswer, ...shared }: GoogleChatRelayDeps): ChatThreadRelay {
  return startChatThreadRelay<GoogleChatThreadRecord>({
    ...shared,
    holdAnswer,
    ...posting(api),
    logTag: 'google-chat-relay',
    texts: GOOGLE_CHAT_TEXT,
    post: ({ key, installationId, space, threads }, post) =>
      api.post(installationId, { space, thread: threads.at(-1) ?? null, viewer: null }, { key, what: post.what, markdown: 'markdown' in post ? post.markdown : post.text }),
    enabled: enabled ?? posting(api).enabled,
  });
}
