/**
 * The Slack thread relay (PAN-6601 WI-7, FR-2, FR-5, NFR-3): `chat-thread-relay.ts` over the Slack
 * records, with the questions and permission requests of `slack-ask-watch.ts` (PAN-6602).
 *
 * A pass is skipped while slack.com is resting. Log lines are `[slack-relay] <thread key> <outcome>`.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { isHostResting } from '../../../lib/network/outbound.js';
import { approvalGate } from './approval-gate.js';
import { ReactionRightMissing, type ReactionPort } from './chat-reactions.js';
import { type ChatRoomPort, makeChatRooms } from './chat-rooms.js';
import {
  CHAT_ASK_SETTLE_MS,
  CHAT_RELAY_MAX_ATTEMPTS,
  CHAT_RELAY_TICK_MS,
  startChatThreadRelay,
  type ChatThreadRelay,
  type ChatThreadRelayOptions,
} from './chat-thread-relay.js';
import type { ChatStatusPost } from './chat-status-line.js';
import type { ChatTiePort } from './chat-tie-runner.js';
import type { IntegrationInstalls } from './integration-installs.js';
import { gaveNoAnswer } from './linear-command-run.js';
import type { SlackAskWatch } from './slack-ask-watch.js';
import { safeAnswer, SLACK_NAME, SLACK_TEXT } from './slack-request.js';
import type { SlackThreadRecord, SlackThreadStore } from './slack-threads.js';
import { isSlackTransient, loadSlackFile, SLACK_HOST, SlackApiError, type SlackWebApi } from './slack-web-api.js';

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
  /** Default: the approval gate. */
  readonly holdAnswer?: ChatThreadRelayOptions<SlackThreadRecord>['holdAnswer'];
  readonly enabled?: () => Promise<boolean>;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
}

/** What a post to Slack can meet, for the relay and for the tied channels. */
const SLACK_POSTING = {
  notReached: gaveNoAnswer,
  isTransient: isSlackTransient,
  safeAnswer,
  resting: () => isHostResting(SLACK_HOST),
  enabled: async () => (await loadConfigNoMigration()).config.integrations.slack.delegation,
};

/** How the status line of a question is posted in its thread and changed there (PAN-8249). */
export function slackStatusPost(
  api: Pick<SlackWebApi, 'postLine' | 'updateLine'>,
  { installationId, channel, threadTs }: { readonly installationId: string; readonly channel: string; readonly threadTs: string },
): ChatStatusPost {
  return {
    post: (text) => api.postLine(installationId, { channel, threadTs, text }),
    change: (ts, text) => api.updateLine(installationId, { channel, ts }, text),
    mayRetry: (error) => isSlackTransient(error) || gaveNoAnswer(error),
  };
}

const SLACK_REACTIONS = { seen: 'eyes', started: 'thumbsup' } as const;

/** How a message of a person gets 👀 and 👍 (PAN-8485). Its event id is `msg:<channel>:<ts>`. */
export function slackReactionPort(api: Pick<SlackWebApi, 'react'>): ReactionPort {
  return {
    async react({ installationId, eventId }, step) {
      const [, channel, ts] = eventId.split(':');
      if (!channel || !ts) throw new Error('not the event id of a Slack message');
      try {
        await api.react(installationId, { channel, ts, name: SLACK_REACTIONS[step] });
      } catch (error) {
        throw error instanceof SlackApiError && error.code === 'missing_scope' ? new ReactionRightMissing() : error;
      }
    },
  };
}

/** How the tied channels are posted to (PAN-7880). */
export function slackTiePort(api: Pick<SlackWebApi, 'post' | 'postLine' | 'updateLine' | 'file'>): ChatTiePort {
  return {
    ...SLACK_POSTING,
    name: SLACK_NAME,
    async post({ installationId, place, thread }, { what: _what, ...body }) {
      if (thread === null) throw new Error('a Slack message has a thread');
      await api.post(installationId, { channel: place, threadTs: thread, ...body });
    },
    statusPost({ installationId, place, thread }) {
      if (thread === null) throw new Error('a Slack message has a thread');
      return slackStatusPost(api, { installationId, channel: place, threadTs: thread });
    },
    loadFile: ({ installationId }, ref) => loadSlackFile(api, installationId, ref),
  };
}

/** How a managed bot answers in a thread, for a rule (PAN-8192) or for a person who asked it there (PAN-8194). Slack has no id for a post, so an unsure one is looked for in the thread. */
export function slackChatRooms({ api, store, installs, now }: {
  readonly api: Pick<SlackWebApi, 'post' | 'postFiles' | 'channelName' | 'hasPosted'>;
  readonly store: SlackThreadStore;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly now?: () => number;
}): ChatRoomPort {
  return makeChatRooms<SlackThreadRecord>({
    ...SLACK_POSTING,
    door: 'slack',
    store,
    installs,
    now,
    post: ({ installationId, channel, threadTs }, { what: _what, ...body }) => api.post(installationId, { channel, threadTs, ...body }),
    // A token that overdeck.ai did not hand out is another kind of error: then nothing was sent.
    isUnsure: (error) => error instanceof SlackApiError && (error.code === 'unavailable' || error.code === 'unconfirmed'),
    postFile: ({ installationId, channel, threadTs }, { name, bytes, words }, signal) => api.postFiles(installationId, { channel, threadTs }, [{ name, bytes }], signal, words),
    holds: ({ installationId, channel, threadTs }, words, sinceMs) => api.hasPosted(installationId, { channel, threadTs, words, sinceMs }),
    async labelOf({ installationId, channel }) {
      if (channel.startsWith('D')) return 'a direct message in Slack';
      const name = await api.channelName(installationId, channel).catch(() => null);
      return name === null ? `the Slack channel ${channel}` : `#${name} in Slack`;
    },
  });
}

export function startSlackThreadRelay({ api, enabled, holdAnswer = approvalGate.holdAnswer, ...shared }: SlackThreadRelayDeps): SlackThreadRelay {
  return startChatThreadRelay<SlackThreadRecord>({
    ...shared,
    holdAnswer,
    ...SLACK_POSTING,
    logTag: 'slack-relay',
    texts: SLACK_TEXT,
    post: ({ installationId, channel, threadTs }, { what: _what, ...body }) => api.post(installationId, { channel, threadTs, ...body }),
    enabled: enabled ?? SLACK_POSTING.enabled,
  });
}
