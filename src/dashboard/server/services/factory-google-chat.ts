/**
 * The Google Chat delegation handler (PAN-7718 WI-4). How work is claimed, started and followed is
 * `chat-delegation.ts`, which every chat provider shares. This file is its Google Chat side.
 *
 * The connect Worker seals each message and click to this machine, and the intake (`factory-intake.ts`)
 * checks the person and claims the event. `install(view)` grants the actions when the operator turned on
 * `integrations.google_chat.delegation`; otherwise the intake only records the request, and `recorded`
 * tells the thread so.
 *
 * - In a space, a mention belongs to the record of its thread.
 * - In a direct message, `locateDirect` finds the record (D-6). A message that only follows from the last
 *   work and goes to an issue's agent is confirmed once per run, because the person may mean something
 *   else.
 * - "stop" ends the work of its record: in a direct message that is a known thread's, else the newest
 *   work that runs now.
 * - A click on the card of a question or a permission request goes to `google-chat-asks.ts` (PAN-7719). Any
 *   other click belongs to the record whose open question has the choice id of the button (D-7). Google may
 *   have opened a new thread for the card.
 * - A reply or a "stop" in a direct message below a card that still waits answers nothing and reaches no
 *   work: the person is told to use the card (PAN-7719 D-5).
 *
 * The request is read without the space's default project first, because the default must not decide
 * which work a message belongs to.
 *
 * Posts go through the Worker (`google-chat-api.ts`), to the record's last thread, and may wait 30
 * seconds when Google asks for time (D-13). Nothing here waits for one (NFR-4).
 */
import type { DelegationCommand } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import type { NormalizedIntegrationsConfig } from '../../../lib/config-yaml/integrations.js';
import { ChatDelegation, defaultChatDeps, type ChatAsk, type ChatDelegationDeps, type ChatPort } from './chat-delegation.js';
import { parseProjectChoice } from './chat-request.js';
import { emptyChatRecord, hasWork } from './chat-threads.js';
import { defaultStopConversation, type DoorAnswer } from './delegation-conversations.js';
import { githubProjectLookups, type GitHubProjectLookups } from './factory-github.js';
import { createGoogleChatApi, isGoogleChatOffline, isGoogleChatTransient, POST_PATIENCE_MS, type GoogleChatApi } from './google-chat-api.js';
import { parseCardAnswer } from './google-chat-ask-card.js';
import { createGoogleChatAsks, type GoogleChatAsks } from './google-chat-asks.js';
import type { ChatTieRunner } from './chat-tie-runner.js';
import { googleChatTiePort, startGoogleChatRelay } from './google-chat-relay.js';
import { GOOGLE_CHAT_NAME, GOOGLE_CHAT_STOP_TEXT, GOOGLE_CHAT_TEXT, locateDirect, readGoogleChatRequest, type DirectPlace } from './google-chat-request.js';
import { labelOf } from './google-chat-text.js';
import { directRecordKey, GoogleChatThreadStore, spaceRecordKey, threadsWith, type GoogleChatThreadRecord } from './google-chat-threads.js';
import type { IntegrationHandler, IntegrationHandlerOutcome, IntegrationHandlerRegistry } from './integration-handlers.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { IntegrationDirectoryPort } from './integration-requests.js';

export { POST_PATIENCE_MS } from './google-chat-api.js';

/** The caller name a message to an agent carries. */
export const GOOGLE_CHAT_CALLER = 'google-chat-reply';
/** The most buttons the Worker takes for one card. */
export const GOOGLE_CHAT_BUTTONS_MAX = 50;
/** The mark in `postedKeys` that `toAgent` was said for this run. */
const TO_AGENT_KEY = 'toAgent';

export interface GoogleChatHandlerDeps extends ChatDelegationDeps<GoogleChatThreadRecord> {
  readonly store: Pick<GoogleChatThreadStore, 'get' | 'update' | 'find'>;
  readonly api: Pick<GoogleChatApi, 'post'>;
  /** The answers to questions and permission requests on their cards (PAN-7719). */
  readonly asks: Pick<GoogleChatAsks, 'click' | 'hasOpenCard' | 'idle'>;
  config(): Promise<NormalizedIntegrationsConfig['googleChat']>;
  readonly github: GitHubProjectLookups;
  stopConversation(name: string): Promise<DoorAnswer>;
}

export type GoogleChatHandler = IntegrationHandler & {
  /** This process claimed work for the record and has not finished starting it. */
  isStarting(key: string): boolean;
  /** Resolves once everything started so far has settled (tests). */
  idle(): Promise<void>;
};

/** One message or click from Google Chat and the record it belongs to. */
interface Ask extends ChatAsk {
  readonly space: string;
  /** The thread it was written in; its record may post in another one. */
  readonly thread: string | null;
  readonly direct: boolean;
}

/** `key` is the one of a new record, until the message turns out to belong to another. */
function askOf(command: DelegationCommand): Ask | null {
  if (command.replyTo.kind !== 'google-chat-thread') return null;
  const { installationId, event, actorId: requester } = command;
  const { space, thread, direct } = command.replyTo;
  // `msg:<space>:<message>` or `act:<space>:<message>:…`.
  const messageId = event.id.split(':')[2];
  const key = direct ? (messageId ? directRecordKey(installationId, space, messageId) : null) : spaceRecordKey(installationId, space, thread);
  if (key === null) return null;
  return {
    key,
    installationId,
    space,
    thread,
    direct,
    eventId: event.id,
    deliveryId: event.deliveryId,
    requester,
    text: 'text' in command ? (command.text ?? '').trim() : '',
    quoted: command.action === 'start' ? (command.context ?? null) : null,
    files: command.action === 'start' ? (command.files ?? 0) : 0,
  };
}

function googleChatPort({ api, store, stopConversation }: Pick<GoogleChatHandlerDeps, 'api' | 'store' | 'stopConversation'>): ChatPort<Ask, GoogleChatThreadRecord> {
  const patience = { patienceMs: POST_PATIENCE_MS };
  const post: ChatPort<Ask, GoogleChatThreadRecord>['post'] = async ({ key, installationId, space, thread, direct }, { what, text, buttons }) => {
    const to = { space, thread: (await store.get(key))?.threads.at(-1) ?? thread, viewer: null };
    if (buttons === undefined) return api.post(installationId, to, { key, what, markdown: text }, patience);
    const card = {
      title: text,
      text: direct ? GOOGLE_CHAT_TEXT.chooseInDirect : GOOGLE_CHAT_TEXT.chooseInSpace,
      buttons: buttons.map(({ label, value }) => ({ label: labelOf(label), value })),
      input: null,
    };
    return api.post(installationId, to, { key, what, card }, patience);
  };
  return {
    name: GOOGLE_CHAT_NAME,
    logTag: 'google-chat-agent',
    caller: GOOGLE_CHAT_CALLER,
    dedupPrefix: 'google-chat',
    buttonsMax: GOOGLE_CHAT_BUTTONS_MAX,
    texts: GOOGLE_CHAT_TEXT,
    newRecord: (ask, now) => ({ ...emptyChatRecord(ask, now), space: ask.space, direct: ask.direct, threads: threadsWith([], ask.thread), askedAt: now }),
    plainText: ({ text }) => text,
    /** Google does not let an app read what others wrote. The quoted message comes with the event (D-4). */
    earlierMessages: async () => null,
    post,
    /** A direct message has nobody else, and takes a normal post. */
    tellPerson: (ask, message) =>
      ask.direct
        ? post(ask, message)
        : api.post(ask.installationId, { space: ask.space, thread: ask.thread, viewer: ask.requester }, { key: ask.key, what: message.what, markdown: message.text }, patience),
    placeOf: ({ installationId, space, thread, direct }) => (direct ? null : { provider: 'google-chat', installationId, place: space, thread }),
    isTransient: (error) => isGoogleChatTransient(error) || isGoogleChatOffline(error),
    stop: {
      texts: GOOGLE_CHAT_STOP_TEXT,
      conversation: stopConversation,
      runsOf: (issueId) => store.find((record) => record.issue?.issueId === issueId),
    },
  };
}

function defaultDeps(): Omit<GoogleChatHandlerDeps, 'store' | 'api' | 'asks'> {
  return {
    ...defaultChatDeps(),
    config: async () => (await loadConfigNoMigration()).config.integrations.googleChat,
    github: githubProjectLookups,
    stopConversation: defaultStopConversation,
  };
}

export function createGoogleChatHandler(overrides: Partial<GoogleChatHandlerDeps> & Pick<GoogleChatHandlerDeps, 'store' | 'api' | 'asks'>): GoogleChatHandler {
  const deps: GoogleChatHandlerDeps = { ...defaultDeps(), ...overrides };
  const { store } = deps;
  const chat = new ChatDelegation(googleChatPort(deps), deps);

  const inSameSpace = (ask: Ask) => (record: GoogleChatThreadRecord) => record.installationId === ask.installationId && record.space === ask.space;

  /**
   * The message is now the last one of its record. Says whether the person must hear that it goes to the
   * issue's agent; the mark is written here, so a second message does not say it again.
   */
  async function reach(ask: Ask, { record, by }: DirectPlace): Promise<string | null> {
    let confirm: string | null = null;
    await store.update(
      record.key,
      (current) => {
        if (current === null) return null;
        const { issue } = current;
        confirm = by === 'recent' && issue !== null && !issue.postedKeys.includes(TO_AGENT_KEY) ? issue.issueId : null;
        return {
          ...current,
          threads: threadsWith(current.threads, ask.thread),
          askedAt: deps.now(),
          issue: issue !== null && confirm !== null ? { ...issue, postedKeys: [...issue.postedKeys, TO_AGENT_KEY] } : issue,
        };
      },
      deps.now(),
    );
    return confirm;
  }

  async function message(written: Ask, action: 'start' | 'steer' | 'stop'): Promise<IntegrationHandlerOutcome> {
    if (written.direct && action !== 'start' && (await deps.asks.hasOpenCard(written))) return chat.notice(written, GOOGLE_CHAT_TEXT.askOnCard, 'ask_on_card');
    const [{ spaceProjects }, projects] = await Promise.all([deps.config(), deps.listProjects()]);
    const lookups = { projects, projectOf: (issueId: string) => deps.resolveProject(issueId), missingHome: deps.missingHome, github: deps.github };
    const named = readGoogleChatRequest(written.text, { ...lookups, defaultProject: null });
    let ask = written;
    let confirm: string | null = null;
    if (written.direct) {
      const records = await store.find((record) => record.direct && inSameSpace(written)(record));
      const { thread, requester, text } = written;
      const place = await locateDirect(
        { action, thread, requester, text, request: named },
        records,
        { projects, now: deps.now(), runningAgentOf: deps.runningAgentOf, isStarting: (key) => chat.isStarting(key) },
      );
      if (place !== null) {
        ask = { ...written, key: place.record.key };
        // Small talk is dropped, so it reaches nothing.
        if (place.by !== 'small_talk') confirm = await reach(written, place);
        // A reply in the thread of its work goes there, whatever it names.
        if (action === 'steer' && place.by === 'thread' && hasWork(place.record)) return chat.steer(ask);
      }
    }
    if (action === 'stop') return chat.stop(ask);
    const request = named.kind === 'unresolved' ? readGoogleChatRequest(ask.text, { ...lookups, defaultProject: spaceProjects[ask.space] ?? null }) : named;
    const outcome = await chat.start(ask, request, projects);
    if (confirm !== null) chat.notice(ask, GOOGLE_CHAT_TEXT.toAgent(confirm), 'to_agent');
    return outcome;
  }

  async function click(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const answer = parseCardAnswer(ask.text);
    if (answer !== null) return chat.done(ask, await deps.asks.click(ask, answer));
    const choiceId = parseProjectChoice(ask.text)?.choiceId;
    const [record] = choiceId === undefined ? [] : await store.find((candidate) => inSameSpace(ask)(candidate) && candidate.choice?.id === choiceId);
    // Without a record the core finds no open question under the click's own key, and says so.
    return chat.answer(record === undefined ? ask : { ...ask, key: record.key });
  }

  return {
    provider: 'google-chat',
    async install() {
      const { delegation } = await deps.config();
      return { capabilities: delegation ? { start: true, stop: true, steer: true, answer: true } : {}, project: null };
    },
    async handle({ command }): Promise<IntegrationHandlerOutcome> {
      const ask = askOf(command);
      if (ask === null) return { kind: 'failed', reason: 'no_thread' };
      switch (command.action) {
        case 'start':
        case 'steer':
        case 'stop':
          return message(ask, command.action);
        case 'answer':
          return click(ask);
        default:
          return { kind: 'failed', reason: 'unsupported_action' };
      }
    },
    /** A click gets no notice: its card says nothing that is still true. */
    recorded({ command }): void {
      const ask = command.action === 'answer' ? null : askOf(command);
      if (ask !== null) chat.recorded(ask);
    },
    isStarting: (key) => chat.isStarting(key),
    async idle(): Promise<void> {
      await chat.idle();
      await deps.asks.idle();
    },
  };
}

/**
 * Registers the handler and starts the relay over one record store and one client. Returns the function
 * that undoes both.
 */
export function startGoogleChatDelegation({ directory, handlers, installs, chatTies }: {
  readonly directory: IntegrationDirectoryPort;
  readonly handlers: IntegrationHandlerRegistry;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  /** The spaces that are tied to a conversation (PAN-7880). */
  readonly chatTies?: ChatTieRunner;
}): () => void {
  const store = new GoogleChatThreadStore();
  const api = createGoogleChatApi({ directory });
  const { asks, watch } = createGoogleChatAsks({ api, installs });
  const handler = createGoogleChatHandler({ store, api, asks, ties: chatTies?.ties });
  const unregister = handlers.register(handler);
  const relay = startGoogleChatRelay({ store, api, isStarting: handler.isStarting, asks: watch });
  const untie = chatTies?.register('google-chat', googleChatTiePort(api));
  return () => {
    unregister();
    untie?.();
    relay.stop();
  };
}
