/**
 * The questions and permission requests of Slack-started work (PAN-6602 WI-4, FR-1 to FR-3, FR-6):
 * `chat-ask-watch.ts`, which sends each one as a direct message to the owner.
 */
import { ChatAskWatch, CHAT_ASK_MAX_ATTEMPTS, type ChatAskSendPort, tiedThreadKey } from './chat-ask-watch.js';
import type { ChatAskSources } from './chat-ask-sources.js';
import type { TiedWork } from './chat-ties.js';
import type { IntegrationInstalls } from './integration-installs.js';
import { gaveNoAnswer } from './linear-command-run.js';
import { SLACK_ASK_LOG_TAG, type SlackAskRecord, type SlackAskStore } from './slack-ask-store.js';
import type { SlackAsks } from './slack-asks.js';
import { askMessageOf, safeAnswer } from './slack-request.js';
import type { SlackThreadRecord } from './slack-threads.js';
import { isSlackTransient, type SlackWebApi } from './slack-web-api.js';

export { ChatNotReached as SlackNotReached, type ChatAskWait as SlackAskWait } from './chat-thread-relay.js';

export const SLACK_ASK_MAX_ATTEMPTS = CHAT_ASK_MAX_ATTEMPTS;

export interface SlackAskWatchDeps {
  readonly store: Pick<SlackAskStore, 'all' | 'update'>;
  readonly asks: Pick<SlackAsks, 'isWorking' | 'close' | 'finishEdit' | 'shown' | 'remember' | 'forget'>;
  readonly api: Pick<SlackWebApi, 'openDirect' | 'postDirect' | 'post'>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: Pick<ChatAskSources, 'read'>;
  /** The conversations that channels are connected to (PAN-8481). */
  tied?(): Promise<readonly TiedWork[]>;
  showsQuestions?(): boolean;
  now(): number;
  newId(): string;
  log(line: string): void;
}

function sendPort(api: SlackAskWatchDeps['api']): ChatAskSendPort<SlackAskRecord, SlackThreadRecord> {
  return {
    provider: 'slack',
    logTag: SLACK_ASK_LOG_TAG,
    newRecord: (shared, { key, channel, threadTs }) => ({ ...shared, thread: { key, channel, threadTs }, dm: null }),
    tiedRecord: (shared, work) => ({ ...shared, thread: { key: tiedThreadKey(work), channel: work.place, threadTs: work.thread }, dm: null }),
    inDirect: ({ thread, startedByOther }) => thread.channel.startsWith('D') && !startedByOther,
    async send({ installationId, person }, view) {
      const channel = await api.openDirect(installationId, person);
      return { channel, ts: await api.postDirect(installationId, channel, askMessageOf(view)) };
    },
    async postLine({ installationId, thread: { channel, threadTs } }, post) {
      if (threadTs !== null) await api.post(installationId, { channel, threadTs, ...('markdown' in post ? { markdown: safeAnswer(post.markdown) } : post) });
    },
    isTransient: isSlackTransient,
    notReached: gaveNoAnswer,
  };
}

export class SlackAskWatch extends ChatAskWatch<SlackAskRecord, SlackThreadRecord> {
  constructor({ api, ...deps }: SlackAskWatchDeps) {
    super({ ...deps, port: sendPort(api) });
  }
}
