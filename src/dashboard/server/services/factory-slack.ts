/**
 * The Slack delegation handler (PAN-6601 WI-6, FR-1 to FR-4, FR-6).
 *
 * The connect Worker seals the event to this machine and posts nothing for a delivered one (PAN-8000);
 * that work began is said from here (`chat-delegation.ts`). The intake
 * (`factory-intake.ts`) checks the person against the install's allowlist, claims the event and
 * calls this handler. `install(view)` grants `start`, `steer` and `answer` when the operator turned
 * on `integrations.slack.delegation`; otherwise the intake only records the request, and `recorded`
 * tells the thread so.
 *
 * - `start` is a mention or a direct message. One that names an issue starts it like
 *   `pan start <ID> --plan auto`, resumes it, or joins the agent that already runs. One that names
 *   none opens a conversation in the project it is about, and asks which project with buttons when
 *   it cannot tell. In a thread that already has work it is a reply instead.
 * - `steer` is a plain reply in the thread. It reaches the thread's agent, else its conversation.
 *   Without either it is dropped: people talk in old threads (D-16).
 * - `answer` is a click on a project button. Only the person who asked can choose.
 * - A click on a button of a question or a permission request, and any message in the thread of its
 *   direct message, go to `slack-asks.ts` (PAN-6602). Such a message never starts or steers work.
 *
 * PAN-7881: only the owner's own click or reply answers an ask. A message of anybody else waits at the
 * approval gate; `written` says what it would do and `approved` does it with what the owner saw.
 *
 * PAN-7891: a file is loaded by its id with the workspace's token. A workspace that was connected before
 * Overdeck asked for `files:read` gets the text through, and the thread says what to press.
 *
 * PAN-8250: the files of an answer that the owner let through go into the thread of its text, all at once. A workspace
 * from before Overdeck asked for `files:write` gives the owner a sentence that says what to press.
 *
 * PAN-7895: the owner's first mention in a channel offers it to them, so that they can allow its people.
 * A group message is not offered, because Slack gives Overdeck neither its name nor its people.
 *
 * PAN-8249: "waits for approval" and "approved" are one line of the thread (`chat-status-line.ts`).
 *
 * How the work is claimed, started and followed is `chat-delegation.ts`, which every chat provider
 * shares. This file is its Slack side: what a record names, what a post is, and who may answer an ask.
 * The request text of an open project question waits in memory only (D-10). Logs carry one line per
 * outcome, `[slack-agent] <deliveryId> <outcome>`: never a text, a name or a token (NFR-4).
 */
import { randomUUID } from 'node:crypto';

import { chatFileFacts, chatQuote, type ChatQuoteFacts, type DelegationCommand, type IntegrationInstallView } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import type { NormalizedIntegrationsConfig } from '../../../lib/config-yaml/integrations.js';
import { offerPlace } from '../../../lib/overdeck/chat-place-records.js';
import { AnswerFilesRefused } from './approval-answer-files.js';
import { type ApprovedMessage, NO_MODEL, type Passed, type WrittenMessage } from './approval-gate.js';
import { ChatDelegation, defaultChatDeps, type ChatAsk, type ChatDelegationDeps, type ChatPort } from './chat-delegation.js';
import { hasLoadableFile } from './chat-files.js';
import { everybodyAllowed } from './chat-place-people.js';
import { approvedQuote, isQuoteAlone, waitingQuote } from './chat-request.js';
import { chatReactions } from './chat-reactions.js';
import { registerChatRooms } from './chat-rooms.js';
import { chatStatusLines, type ChatStatusLines, showGateStatus } from './chat-status-line.js';
import { emptyChatRecord } from './chat-threads.js';
import { githubProjectLookups, type GitHubProjectLookups } from './factory-github.js';
import type { IntegrationHandler, IntegrationHandlerOutcome, IntegrationHandlerRegistry, IntegrationInstallOptions } from './integration-handlers.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { IntegrationTokens } from './integration-tokens.js';
import type { ProjectEntry } from './linear-project-choice.js';
import { createSlackAskSources } from './slack-ask-sources.js';
import { SlackAskStore } from './slack-ask-store.js';
import { SlackAskWatch } from './slack-ask-watch.js';
import { SlackAsks } from './slack-asks.js';
import { parseAskValue, plainSlackText, plainSlackThread, readSlackRequest, shownSlackText, SLACK_BUTTONS_MAX, SLACK_NAME, SLACK_TEXT, slackSyntax, type SlackRequest, type SlackStart } from './slack-request.js';
import type { ChatTieRunner } from './chat-tie-runner.js';
import { slackChatRooms, slackReactionPort, slackStatusPost, slackTiePort, startSlackThreadRelay } from './slack-thread-relay.js';
import { slackRecordKey, SlackThreadStore, type SlackThreadRecord } from './slack-threads.js';
import { createSlackWebApi, isSlackTransient, loadSlackFile, SlackApiError, type SlackWebApi } from './slack-web-api.js';

/** The caller name a message to an agent carries. */
export const SLACK_CALLER = 'slack-reply';

export interface SlackHandlerDeps extends ChatDelegationDeps<SlackThreadRecord> {
  readonly store: Pick<SlackThreadStore, 'get' | 'update' | 'find'>;
  readonly api: SlackWebApi;
  /** The answers to questions and permission requests in direct messages (PAN-6602). */
  readonly asks: Pick<SlackAsks, 'click' | 'reply' | 'idle'>;
  /** The one status line of a question (PAN-8249). */
  readonly status: Pick<ChatStatusLines, 'show' | 'clear'>;
  config(): Promise<NormalizedIntegrationsConfig['slack']>;
  readonly github: GitHubProjectLookups;
}

export type SlackHandler = IntegrationHandler & {
  /** This process claimed work for the thread and has not finished starting it. */
  isStarting(key: string): boolean;
  /** Resolves once everything started so far has settled (tests). */
  idle(): Promise<void>;
};

const NO_RIGHT_FOR_FILES = 'Overdeck may not send files in this Slack workspace yet. Press Install Slack again in Settings → Anywhere → Integrations.';
const FILES_UNCONFIRMED = 'Slack did not confirm the files. Look in the channel before you press Send again.';

/** What the owner reads when the files did not arrive. */
function fileTrouble(error: unknown): unknown {
  if (!(error instanceof SlackApiError)) return error;
  if (error.code === 'missing_scope') return new AnswerFilesRefused(NO_RIGHT_FOR_FILES, false);
  return error.code === 'unconfirmed' ? new Error(FILES_UNCONFIRMED) : error;
}

/** One message or click from Slack and the thread it belongs to. */
interface Ask extends ChatAsk {
  readonly channel: string;
  readonly threadTs: string;
  /** The message's own time; it equals `threadTs` for the message that opened the thread. */
  readonly messageTs: string;
  /** As Slack sent it, which `slack-asks.ts` reads. */
  readonly raw: string;
}

/** The shared message without Slack's markup. */
function quoteOf({ quote }: DelegationCommand): ChatQuoteFacts {
  return quote === undefined ? {} : { quote: chatQuote(quote.text === null ? null : plainSlackText(quote.text), quote.writer) };
}

function askOf(command: DelegationCommand, passed: Passed | null): Ask | null {
  if (command.replyTo.kind !== 'slack-thread') return null;
  const { channel, threadTs } = command.replyTo;
  // Only a message that a conversation prepared has no thread, and all the gate does with it is to post it.
  if (threadTs === null) return null;
  const key = slackRecordKey(command.installationId, channel, threadTs);
  if (key === null) return null;
  const raw = 'text' in command ? (command.text ?? '') : '';
  return {
    key,
    installationId: command.installationId,
    channel,
    threadTs,
    // `msg:<channel>:<ts>` (PAN-6141 D-4).
    messageTs: command.event.id.split(':')[2] ?? threadTs,
    eventId: command.event.id,
    deliveryId: command.event.deliveryId,
    requester: command.actorId,
    // A mention alone is no text: the message can be only files.
    text: command.action === 'answer' ? raw : shownSlackText(raw) === '' ? '' : plainSlackText(raw),
    raw,
    ...quoteOf(command),
    ...chatFileFacts(command.files, command.fileRefs),
    passed,
  };
}

/** Where a post that the owner let through goes. A prepared message without a thread starts one in the channel (PAN-8348). */
function postPlace({ installationId, replyTo }: DelegationCommand): { readonly installationId: string; readonly to: { readonly channel: string; readonly threadTs: string | null } } {
  if (replyTo.kind !== 'slack-thread') throw new Error('Overdeck cannot tell which thread the message is from.');
  return { installationId, to: { channel: replyTo.channel, threadTs: replyTo.threadTs } };
}

/** The command with the text the owner let through. An edited text is plain; an unchanged one keeps Slack's links. */
function approvedCommand(command: DelegationCommand, { text }: ApprovedMessage): DelegationCommand {
  if (command.action !== 'start' && command.action !== 'steer') return command;
  return text === shownSlackText(command.text ?? '') ? command : { ...command, text: slackSyntax(text) };
}

function slackPort(api: SlackWebApi): ChatPort<Ask, SlackThreadRecord> {
  const post: ChatPort<Ask, SlackThreadRecord>['post'] = ({ installationId, channel, threadTs }, { text, buttons }) =>
    api.post(installationId, { channel, threadTs, text, ...(buttons ? { buttons } : {}) });
  return {
    provider: 'slack',
    name: SLACK_NAME,
    logTag: 'slack-agent',
    caller: SLACK_CALLER,
    dedupPrefix: 'slack',
    buttonsMax: SLACK_BUTTONS_MAX,
    texts: SLACK_TEXT,
    newRecord: (ask, now) => ({ ...emptyChatRecord(ask, now), channel: ask.channel, threadTs: ask.threadTs }),
    plainText: ({ raw }) => plainSlackText(raw.replace(/^\s*<@[^<>]*>/, '')),
    /** D-11: Slack is asked once, and not for the message that opened the thread. */
    async earlierMessages({ installationId, channel, threadTs, messageTs }) {
      if (messageTs === threadTs) return null;
      return plainSlackThread(await api.readThread(installationId, { channel, threadTs, before: messageTs }));
    },
    post,
    /** A direct message has nobody else, and takes a normal post. Slack hides such a line in a thread that has no replies yet. */
    tellPerson(ask, message) {
      const { installationId, channel, threadTs, messageTs, requester: user } = ask;
      return channel.startsWith('D') ? post(ask, message) : api.postEphemeral(installationId, { channel, threadTs: messageTs === threadTs ? null : threadTs, user, text: message.text });
    },
    placeOf: ({ installationId, channel, threadTs }) => (channel.startsWith('D') ? null : { provider: 'slack', installationId, place: channel, thread: threadTs }),
    /** The mentions before the words are Slack's own tokens, so nobody can write one for somebody else. */
    routeOf({ channel, threadTs, raw }) {
      const opening = /^(?:\s*<@[^<>]*>[\s,:]*)*/.exec(raw)![0];
      const mentioned = [...opening.matchAll(/<@([A-Z0-9]+)(?:\|[^<>]*)?>/g)].map((match) => match[1]!);
      return { place: channel, isDirect: channel.startsWith('D'), thread: threadTs, words: plainSlackText(raw.slice(opening.length)), mentioned };
    },
    loadFile: ({ installationId }, ref) => loadSlackFile(api, installationId, ref),
    isTransient: isSlackTransient,
  };
}

function defaultDeps(): Omit<SlackHandlerDeps, 'store' | 'api' | 'asks'> {
  return {
    ...defaultChatDeps(),
    status: chatStatusLines,
    config: async () => (await loadConfigNoMigration()).config.integrations.slack,
    github: githubProjectLookups,
  };
}

export function createSlackHandler(overrides: Partial<SlackHandlerDeps> & Pick<SlackHandlerDeps, 'store' | 'api' | 'asks'>): SlackHandler {
  const deps: SlackHandlerDeps = { ...defaultDeps(), ...overrides };
  const chat = new ChatDelegation(slackPort(deps.api), deps);
  /** What `slack-asks.ts` did with the message; null when it is not in the thread of an ask. */
  const askReply = (ask: Ask): Promise<string | null> => deps.asks.reply({ ...ask, text: ask.raw });

  /** The request in the command, null for a plain reply, and every project. */
  async function read(command: DelegationCommand, approved?: ApprovedMessage): Promise<{ readonly request: SlackRequest | null; readonly projects: readonly ProjectEntry[] }> {
    const [{ channelProjects }, projects] = await Promise.all([deps.config(), deps.listProjects()]);
    const lookups = { projects, channelProjects, projectOf: (issueId: string) => deps.resolveProject(issueId), missingHome: deps.missingHome, github: deps.github, withFile: ((approved?.withFiles ?? true) && hasLoadableFile(command)) || (command.action === 'start' && isQuoteAlone(shownSlackText(command.text ?? ''), command.quote?.text)) };
    return { request: command.action === 'start' ? readSlackRequest(command, lookups) : null, projects };
  }

  /** The name of the channel for the notice; null when Slack does not answer, undefined when it does not let Overdeck read the channel. */
  async function noticeLabel({ installationId, channel }: Ask): Promise<string | null | undefined> {
    try {
      const name = await deps.api.channelName(installationId, channel);
      return name === null ? null : `#${name}`;
    } catch (error) {
      return error instanceof SlackApiError && error.code === 'refused' ? undefined : null;
    }
  }

  /** An ask took the message as its answer. */
  function taken(ask: Ask, outcome: string): IntegrationHandlerOutcome {
    chat.received(ask);
    return chat.done(ask, outcome);
  }

  async function start(ask: Ask, command: SlackStart): Promise<IntegrationHandlerOutcome> {
    const replied = ask.passed?.by === 'owner' ? await askReply(ask) : null;
    if (replied !== null) return taken(ask, replied);
    const { request, projects } = await read(command);
    return request === null ? chat.steer(ask) : chat.start(ask, request, projects);
  }

  async function steer(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const replied = ask.passed?.by === 'owner' ? await askReply(ask) : null;
    return replied === null ? chat.steer(ask) : taken(ask, replied);
  }

  async function answer(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const answered = parseAskValue(ask.raw);
    if (answered !== null && ask.passed?.by !== 'owner') return chat.tellPerson(ask, SLACK_TEXT.askClosed, 'ask_closed');
    return answered === null ? chat.answer(ask) : chat.done(ask, await deps.asks.click({ ...ask, text: ask.raw }, answered));
  }

  return {
    provider: 'slack',
    async install(_view: IntegrationInstallView): Promise<IntegrationInstallOptions> {
      const { delegation } = await deps.config();
      return { capabilities: delegation ? { start: true, steer: true, answer: true } : {}, project: null };
    },
    async handle({ command }, _context, passed): Promise<IntegrationHandlerOutcome> {
      const ask = askOf(command, passed);
      if (ask === null) return { kind: 'failed', reason: 'no_thread' };
      switch (command.action) {
        case 'start':
          await chat.firstMention(ask, {
            known: async () => (await deps.store.find((record) => record.installationId === ask.installationId && record.channel === ask.channel)).length > 0,
            label: () => noticeLabel(ask),
          });
          return start(ask, command);
        case 'steer':
          return steer(ask);
        case 'answer':
          return answer(ask);
        default:
          return { kind: 'failed', reason: 'unsupported_action' };
      }
    },
    door: {
      async written(command): Promise<WrittenMessage> {
        const ask = askOf(command, null);
        if (ask === null || (command.action !== 'start' && command.action !== 'steer')) return NO_MODEL;
        const { request, projects } = await read(command);
        const { noModel, target, withThread } = await chat.written(ask, request, projects);
        if (noModel) return NO_MODEL;
        const { installationId, channel, requester } = ask;
        const name = channel.startsWith('D') ? null : await deps.api.channelName(installationId, channel).catch(() => null);
        return {
          target,
          place: channel.startsWith('D') ? { key: `person:${requester}`, label: 'Direct message' } : { key: channel, label: `#${name ?? channel}` },
          threadKey: ask.key,
          text: shownSlackText(ask.raw),
          context: async () => ({ ...waitingQuote(ask.quote), files: command.files ?? 0, thread: withThread ? await chat.thread(ask).catch(() => null) : null }),
        };
      },
      async tell(command, text): Promise<void> {
        const ask = askOf(command, null);
        if (ask !== null) await chat.tellWriter(ask, text);
      },
      async status(command, status, text) {
        const ask = askOf(command, null);
        if (ask !== null) await showGateStatus(deps.status, { provider: 'slack', ...ask }, status, text, slackStatusPost(deps.api, ask));
      },
      async current(command) {
        const ask = askOf(command, null);
        if (ask === null) return 'unknown';
        const { installationId, channel, threadTs, messageTs: ts } = ask;
        const now = await deps.api.readMessage(installationId, { channel, threadTs, ts });
        return now === null ? 'gone' : { text: shownSlackText(now) };
      },
      async approved(command, as, passed) {
        const now = approvedCommand(command, as);
        const ask = askOf(now, passed);
        if (ask === null) return { ok: false, reason: 'Overdeck cannot tell which thread the message is from.' };
        const { request, projects } = await read(now, as);
        return chat.approved({ ...ask, text: as.text, ...(ask.quote === undefined ? {} : approvedQuote(as.context)), approved: as }, request, projects);
      },
      loadFile: ({ installationId }, ref) => loadSlackFile(deps.api, installationId, ref),
      async postAnswer(command, markdown) {
        const { installationId, to } = postPlace(command);
        await deps.api.post(installationId, { ...to, markdown });
      },
      async postFiles(command, files, { arrived, signal }) {
        const { installationId, to } = postPlace(command);
        await deps.api.postFiles(installationId, to, files, signal).catch((error: unknown) => {
          throw fileTrouble(error);
        });
        for (const { name } of files) arrived(name);
      },
      // A message that Slack may have taken is not sent again. Files are shared by one last call, which is `unconfirmed`
      // when it got no answer, so every other passing failure left nothing in the channel.
      mayRepeat: (error, what) => (what === 'files' ? isSlackTransient(error) : error instanceof SlackApiError && error.code === 'rate_limited'),
    },
    /** A reply gets no notice: it would repeat the one of the start. */
    recorded({ command }): void {
      const ask = command.action === 'start' ? askOf(command, null) : null;
      if (ask !== null) chat.recorded(ask);
    },
    waits(command): void {
      const ask = askOf(command, null);
      if (ask !== null) chat.received(ask);
    },
    isStarting: (key) => chat.isStarting(key),
    async idle(): Promise<void> {
      await chat.idle();
      await deps.asks.idle();
    },
  };
}

/**
 * Registers the handler and starts the relay over one record store and one Slack client. Returns
 * the function that undoes both.
 */
export function startSlackDelegation({ tokens, handlers, installs, chatTies }: {
  readonly tokens: Pick<IntegrationTokens, 'withToken'>;
  readonly handlers: IntegrationHandlerRegistry;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  /** The channels that are tied to a conversation (PAN-7880). */
  readonly chatTies?: ChatTieRunner;
}): () => void {
  const store = new SlackThreadStore();
  const api = createSlackWebApi({ tokens });
  const shared = { store: new SlackAskStore(), api, installs, sources: createSlackAskSources(), now: Date.now, log: (line: string) => console.info(line) };
  const asks = new SlackAsks(shared);
  const handler = createSlackHandler({ store, api, asks, ties: chatTies?.ties, places: { offer: offerPlace, everybodyAllowed } });
  const unregister = handlers.register(handler);
  const relay = startSlackThreadRelay({ store, api, isStarting: handler.isStarting, asks: new SlackAskWatch({ ...shared, asks, tied: async () => (await chatTies?.ties.tiedWork('slack')) ?? [], newId: randomUUID }) });
  const untie = chatTies?.register('slack', slackTiePort(api));
  const closeReactions = chatReactions.register('slack', slackReactionPort(api));
  const closeRooms = registerChatRooms('slack', slackChatRooms({ api, store, installs }));
  return () => {
    unregister();
    closeRooms();
    closeReactions();
    untie?.();
    relay.stop();
  };
}
