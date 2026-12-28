/**
 * The Slack thread relay (PAN-6601 WI-7, FR-2, FR-5, NFR-3): `chat-thread-relay.ts` over the Slack
 * records, with the questions and permission requests of `slack-ask-watch.ts` (PAN-6602).
 *
 * A pass is skipped while slack.com is resting. Log lines are `[slack-relay] <thread key> <outcome>`.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { isHostResting } from '../../../lib/network/outbound.js';
import {
  CHAT_ASK_SETTLE_MS,
  CHAT_RELAY_MAX_ATTEMPTS,
  CHAT_RELAY_TICK_MS,
  ChatNotReached,
  startChatThreadRelay,
  type ChatThreadRelay,
  type ChatThreadRelayOptions,
} from './chat-thread-relay.js';
import { gaveNoAnswer } from './linear-command-run.js';
import { SlackNotReached, type SlackAskWatch } from './slack-ask-watch.js';
import { safeAnswer, SLACK_TEXT } from './slack-request.js';
import type { SlackThreadRecord, SlackThreadStore } from './slack-threads.js';
import { isSlackTransient, SLACK_HOST, type SlackWebApi } from './slack-web-api.js';

export const SLACK_RELAY_TICK_MS = CHAT_RELAY_TICK_MS;
export const SLACK_RELAY_MAX_ATTEMPTS = CHAT_RELAY_MAX_ATTEMPTS;
export const SLACK_ASK_SETTLE_MS = CHAT_ASK_SETTLE_MS;

export type SlackThreadRelay = ChatThreadRelay;

export interface SlackThreadRelayDeps extends Pick<ChatThreadRelayOptions<SlackThreadRecord>, 'activity' | 'recentMessages' | 'now' | 'log'> {
  readonly store: Pick<SlackThreadStore, 'pending' | 'get' | 'update'>;
  readonly api: Pick<SlackWebApi, 'post'>;
  /** The handler of this process works on a start in the thread (`factory-slack.ts`). */
  readonly isStarting: (key: string) => boolean;
  /** The questions and permission requests of the threads' work (PAN-6602). */
  readonly asks: Pick<SlackAskWatch, 'pass' | 'waitOf' | 'lastClosedAt'>;
  readonly enabled?: () => Promise<boolean>;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
}

export function startSlackThreadRelay({ api, asks, enabled, ...shared }: SlackThreadRelayDeps): SlackThreadRelay {
  return startChatThreadRelay<SlackThreadRecord>({
    ...shared,
    logTag: 'slack-relay',
    texts: SLACK_TEXT,
    post: ({ installationId, channel, threadTs }, { what: _what, ...body }) => api.post(installationId, { channel, threadTs, ...body }),
    notReached: gaveNoAnswer,
    isTransient: isSlackTransient,
    safeAnswer,
    resting: () => isHostResting(SLACK_HOST),
    enabled: enabled ?? (async () => (await loadConfigNoMigration()).config.integrations.slack.delegation),
    asks: {
      async pass(records) {
        try {
          await asks.pass(records);
        } catch (error) {
          throw error instanceof SlackNotReached ? new ChatNotReached() : error;
        }
      },
      waitOf: (conversation) => asks.waitOf(conversation),
      lastClosedAt: (conversation) => asks.lastClosedAt(conversation),
    },
  });
}
