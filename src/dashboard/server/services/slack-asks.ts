/**
 * Answers to the questions and permission requests sent as direct messages in Slack (PAN-6602 WI-3, FR-4,
 * FR-5): `chat-asks.ts` with Slack's direct messages. The message of an ask is its own thread, so a click
 * and a reply count only at its `ts`.
 *
 * `reply` takes a message typed in that thread, which only Slack has. It does not name the question it
 * answers, so it counts only for the one that this process knows the message shows.
 *
 * Log lines are `[slack-ask] <ask id> <outcome>`: never a text or a name.
 */
import type { ChatAskSources } from './chat-ask-sources.js';
import { ChatAsks, isPersonAllowed, type ChatAskAnswerPort, type ChatAskEvent } from './chat-asks.js';
import type { IntegrationInstalls } from './integration-installs.js';
import { SLACK_ASK_LOG_TAG, type SlackAskRecord, type SlackAskStore } from './slack-ask-store.js';
import { askMessageOf, plainSlackText, SLACK_TEXT } from './slack-request.js';
import { isSlackTransient, type SlackWebApi } from './slack-web-api.js';

export interface SlackAsksDeps {
  readonly store: Pick<SlackAskStore, 'get' | 'all' | 'update'>;
  readonly api: Pick<SlackWebApi, 'post' | 'postEphemeral' | 'updateDirect'>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: ChatAskSources;
  now(): number;
  log(line: string): void;
}

/** One click or message from Slack. For a click `threadTs` is the message that holds the button. */
export interface SlackAskEvent extends ChatAskEvent {
  readonly channel: string;
  readonly threadTs: string;
  readonly text: string;
}

/** Is the person allowed to use Overdeck in this workspace now? Throws when overdeck.ai did not say. */
export function isSlackPersonAllowed(installs: Pick<IntegrationInstalls, 'get'>, installationId: string, person: string): Promise<boolean> {
  return isPersonAllowed(installs, 'slack', installationId, person);
}

function isAt(ask: SlackAskRecord, event: SlackAskEvent): boolean {
  return ask.installationId === event.installationId && ask.dm?.channel === event.channel && ask.dm.ts === event.threadTs;
}

function answerPort(api: SlackAsksDeps['api']): ChatAskAnswerPort<SlackAskEvent, SlackAskRecord> {
  return {
    provider: 'slack',
    logTag: SLACK_ASK_LOG_TAG,
    texts: SLACK_TEXT,
    isAt,
    async update({ installationId, dm }, view) {
      if (dm !== null) await api.updateDirect(installationId, dm, askMessageOf(view));
    },
    /** A direct message has nobody else, and takes a normal post. */
    tell: ({ installationId, channel, threadTs, requester: user }, text) =>
      channel.startsWith('D') ? api.post(installationId, { channel, threadTs, text }) : api.postEphemeral(installationId, { channel, threadTs, user, text }),
    isTransient: isSlackTransient,
  };
}

export class SlackAsks extends ChatAsks<SlackAskEvent, SlackAskRecord> {
  private readonly records: SlackAsksDeps['store'];

  constructor({ api, ...deps }: SlackAsksDeps) {
    super({ ...deps, port: answerPort(api) });
    this.records = deps.store;
  }

  /** Null when the thread is not that of an ask's direct message; the event is for somebody else then. */
  async reply(event: SlackAskEvent): Promise<string | null> {
    const ask = (await this.records.all()).find((candidate) => isAt(candidate, event));
    if (ask === undefined) return null;
    if (ask.person !== event.requester) return this.tell(event, SLACK_TEXT.askNotYours, 'ask_not_yours');
    if (ask.state === 'closed') return this.tell(event, SLACK_TEXT.askClosed, 'ask_closed');
    if (ask.kind === 'permission') return this.tell(event, SLACK_TEXT.askUseButtons, 'ask_use_buttons');
    const text = plainSlackText(event.text.replace(/^\s*<@[^<>]*>/, '')).trim();
    if (text === '') return this.tell(event, SLACK_TEXT.askEmpty, 'ask_empty');
    return this.take(event, ask, { kind: 'typed', askId: ask.id, question: null, text });
  }
}
