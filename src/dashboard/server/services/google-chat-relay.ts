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
import { startChatThreadRelay, type ChatRelayAsks, type ChatThreadRelay, type ChatThreadRelayOptions } from './chat-thread-relay.js';
import { isGoogleChatOffline, isGoogleChatTransient, type GoogleChatApi } from './google-chat-api.js';
import { GOOGLE_CHAT_TEXT } from './google-chat-request.js';
import { safeGoogleChatText } from './google-chat-text.js';
import type { GoogleChatThreadRecord } from './google-chat-threads.js';

export interface GoogleChatRelayDeps extends Pick<ChatThreadRelayOptions<GoogleChatThreadRecord>, 'store' | 'isStarting' | 'derivedState' | 'activity' | 'recentMessages' | 'now' | 'log'> {
  readonly api: Pick<GoogleChatApi, 'isOnline' | 'post'>;
  /** The questions and permission requests of the records' work. */
  readonly asks: ChatRelayAsks<GoogleChatThreadRecord>;
  /** Default: the approval gate. */
  readonly holdAnswer?: ChatThreadRelayOptions<GoogleChatThreadRecord>['holdAnswer'];
  readonly enabled?: () => Promise<boolean>;
}

export function startGoogleChatRelay({ api, enabled, holdAnswer = approvalGate.holdAnswer, ...shared }: GoogleChatRelayDeps): ChatThreadRelay {
  return startChatThreadRelay<GoogleChatThreadRecord>({
    ...shared,
    holdAnswer,
    logTag: 'google-chat-relay',
    texts: GOOGLE_CHAT_TEXT,
    post: ({ key, installationId, space, threads }, post) =>
      api.post(installationId, { space, thread: threads.at(-1) ?? null, viewer: null }, { key, what: post.what, markdown: 'markdown' in post ? post.markdown : post.text }),
    notReached: isGoogleChatOffline,
    isTransient: isGoogleChatTransient,
    safeAnswer: safeGoogleChatText,
    resting: () => !api.isOnline(),
    enabled: enabled ?? (async () => (await loadConfigNoMigration()).config.integrations.googleChat.delegation),
  });
}
