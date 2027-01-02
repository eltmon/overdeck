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
 * PAN-7881: only the owner's own click answers a card. A message of anybody else waits at the approval gate,
 * except a "stop"; `written` says what it would do and `approved` does it with what the owner saw. Google
 * does not let an app read a message again, so `current` never knows.
 *
 * PAN-7990: the answer to a mention that opens its thread is posted in the space when a tied conversation gives
 * it. Google folds the replies of a thread away, so nobody would see it there.
 *
 * PAN-8249: "waits for approval" and "approved" are one line of the thread (`chat-status-line.ts`).
 *
 * PAN-7895: the owner's first mention in a space offers it to them, so that they can allow its people.
 *
 * PAN-8250: the files of an answer that the owner let through go one by one to the place of its text, each as a message
 * with its content (`google-chat-file-text.ts`). What Google refuses the gate tells the owner.
 *
 * The request is read without the space's default project first, because the default must not decide
 * which work a message belongs to.
 *
 * Posts go through the Worker (`google-chat-api.ts`), to the record's last thread, and may wait 30
 * seconds when Google asks for time (D-13). Nothing here waits for one (NFR-4).
 */
import { createHash } from 'node:crypto';

import { chatFileFacts, type ChatQuoteFacts, type DelegationCommand } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import type { NormalizedIntegrationsConfig } from '../../../lib/config-yaml/integrations.js';
import { offerPlace } from '../../../lib/overdeck/chat-place-records.js';
import { unlessAborted } from '../../../lib/time-limit.js';
import { NO_MODEL, type Passed, type WrittenMessage } from './approval-gate.js';
import { ChatDelegation, defaultChatDeps, type ChatAsk, type ChatDelegationDeps, type ChatPort } from './chat-delegation.js';
import { hasLoadableFile } from './chat-files.js';
import { everybodyAllowed } from './chat-place-people.js';
import { approvedQuote, isQuoteAlone, parseProjectChoice, waitingQuote, type ChatRequest } from './chat-request.js';
import { chatReactions } from './chat-reactions.js';
import { registerChatRooms } from './chat-rooms.js';
import { chatStatusLines, type ChatStatusLines, showGateStatus } from './chat-status-line.js';
import { emptyChatRecord, hasWork } from './chat-threads.js';
import { defaultStopConversation, type DoorAnswer } from './delegation-conversations.js';
import { githubProjectLookups, type GitHubProjectLookups } from './factory-github.js';
import { createGoogleChatApi, GoogleChatPostError, isGoogleChatOffline, isGoogleChatTransient, loadGoogleChatFile, PART_PAUSE_MS, POST_PATIENCE_MS, type GoogleChatApi, type GoogleChatTarget } from './google-chat-api.js';
import { parseCardAnswer } from './google-chat-ask-card.js';
import { createGoogleChatAsks, type GoogleChatAsks } from './google-chat-asks.js';
import type { ChatTieRunner } from './chat-tie-runner.js';
import { googleChatReactionPort, googleChatRooms, googleChatStatusPost, googleChatTiePort, startGoogleChatRelay } from './google-chat-relay.js';
import { GOOGLE_CHAT_NAME, GOOGLE_CHAT_STOP_TEXT, GOOGLE_CHAT_TEXT, locateDirect, readGoogleChatRequest, type DirectPlace } from './google-chat-request.js';
import { labelOf } from './google-chat-text.js';
import { directRecordKey, GoogleChatThreadStore, spaceRecordKey, threadsWith, type GoogleChatThreadRecord } from './google-chat-threads.js';
import type { IntegrationHandler, IntegrationHandlerOutcome, IntegrationHandlerRegistry } from './integration-handlers.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { IntegrationDirectoryPort } from './integration-requests.js';
import type { ProjectEntry } from './linear-project-choice.js';

export { POST_PATIENCE_MS } from './google-chat-api.js';

/** The caller name a message to an agent carries. */
export const GOOGLE_CHAT_CALLER = 'google-chat-reply';
/** The most buttons the Worker takes for one card. */
export const GOOGLE_CHAT_BUTTONS_MAX = 50;
/** The mark in `postedKeys` that `toAgent` was said for this run. */
const TO_AGENT_KEY = 'toAgent';

export interface GoogleChatHandlerDeps extends ChatDelegationDeps<GoogleChatThreadRecord> {
  readonly store: Pick<GoogleChatThreadStore, 'get' | 'update' | 'find'>;
  readonly api: Pick<GoogleChatApi, 'post' | 'deleteText' | 'postFile' | 'file'>;
  /** The answers to questions and permission requests on their cards (PAN-7719). */
  readonly asks: Pick<GoogleChatAsks, 'click' | 'hasOpenCard' | 'idle'>;
  /** The one status line of a question (PAN-8249). */
  readonly status: Pick<ChatStatusLines, 'show' | 'clear'>;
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

const UPLOAD_UNANSWERED = 'overdeck.ai did not take the file. It may not support files yet.';
const FILE_UNAVAILABLE = 'The file did not get to the space. The trouble is at overdeck.ai or at Google, and not in this space.';
const TOO_MANY_FILES = '100 files are already online for this connection. Each one ends after 7 days.';

/** What the owner reads when a file did not arrive. */
function fileTrouble(error: unknown): unknown {
  if (!(error instanceof GoogleChatPostError)) return error;
  if (error.reason === 'too_many_files') return new Error(TOO_MANY_FILES);
  if (error.reason === 'upstream_unavailable') return new Error(FILE_UNAVAILABLE);
  // `files_refused` comes from a Worker that still asks Google to take the file (PAN-8329). It says nothing about the space.
  return error.reason === 'upload_unanswered' || error.reason === 'files_refused' ? new Error(UPLOAD_UNANSWERED) : error;
}

/** One message or click from Google Chat and the record it belongs to. */
interface Ask extends ChatAsk {
  readonly space: string;
  /** The thread it was written in; its record may post in another one. */
  readonly thread: string | null;
  readonly direct: boolean;
}

/** An entry that waits since before PAN-8023 has the quoted text in `context`. */
function quoteOf(command: DelegationCommand): ChatQuoteFacts {
  if (command.quote !== undefined) return { quote: command.quote };
  return command.action === 'start' && command.context ? { quote: { text: command.context, writer: null } } : {};
}

/** `key` is the one of a new record, until the message turns out to belong to another. */
function askOf(command: DelegationCommand, passed: Passed | null): Ask | null {
  if (command.replyTo.kind !== 'google-chat-thread') return null;
  const { installationId, event, actorId: requester } = command;
  const { space, thread, direct, opensThread } = command.replyTo;
  // `msg:<space>:<message>` or `act:<space>:<message>:…`.
  const messageId = event.id.split(':')[2];
  const key = direct ? (messageId ? directRecordKey(installationId, space, messageId) : null) : spaceRecordKey(installationId, space, thread);
  if (key === null) return null;
  const text = 'text' in command ? (command.text ?? '').trim() : '';
  return {
    key,
    installationId,
    space,
    thread,
    direct,
    eventId: event.id,
    deliveryId: event.deliveryId,
    requester,
    text,
    ...(opensThread === true ? { asked: text } : {}),
    ...quoteOf(command),
    ...chatFileFacts(command.files, command.fileRefs),
    passed,
  };
}

/** Where a post about the message goes: the last thread of its record, else its own. */
async function threadOf(store: Pick<GoogleChatThreadStore, 'get'>, { key, thread }: Pick<Ask, 'key' | 'thread'>): Promise<string | null> {
  return (await store.get(key))?.threads.at(-1) ?? thread;
}

function googleChatPort({ api, store, stopConversation }: Pick<GoogleChatHandlerDeps, 'api' | 'store' | 'stopConversation'>): ChatPort<Ask, GoogleChatThreadRecord> {
  const patience = { patienceMs: POST_PATIENCE_MS };
  const post: ChatPort<Ask, GoogleChatThreadRecord>['post'] = async (ask, { what, text, buttons }) => {
    const { key, installationId, space, direct } = ask;
    const to = { space, thread: await threadOf(store, ask), viewer: null };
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
    provider: 'google-chat',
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
    loadFile: ({ installationId, space }, { ref }) => loadGoogleChatFile(api, installationId, space, ref),
    post,
    /** A direct message has nobody else, and takes a normal post. */
    tellPerson: (ask, message) =>
      ask.direct
        ? post(ask, message)
        : api.post(ask.installationId, { space: ask.space, thread: ask.thread, viewer: ask.requester }, { key: ask.key, what: message.what, markdown: message.text }, patience),
    placeOf: ({ installationId, space, thread, direct }) => (direct ? null : { provider: 'google-chat', installationId, place: space, thread }),
    /** Many direct messages have no threads, so one is one conversation with a bot. */
    routeOf: ({ space, thread, direct, text }) => ({ place: space, isDirect: direct, thread: direct ? '' : thread ?? '', words: text, mentioned: [] }),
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
    status: chatStatusLines,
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

  /** The held answer is one of a tied conversation, and its question opened a thread. Work of the thread itself answers there. */
  async function isAnsweredInSpace({ key, installationId, space, asked }: Ask): Promise<boolean> {
    if (asked === undefined || deps.ties === undefined) return false;
    return (await deps.ties.at({ provider: 'google-chat', installationId, place: space })) !== null && !hasWork(await store.get(key));
  }

  /** Where an answer that the owner let through goes, and its files with it. */
  async function answerPlace(command: DelegationCommand): Promise<{ readonly ask: Ask; readonly to: GoogleChatTarget }> {
    const ask = askOf(command, null);
    if (ask === null) throw new Error('Overdeck cannot tell which thread the message is from.');
    return { ask, to: { space: ask.space, thread: (await isAnsweredInSpace(ask)) ? null : ask.thread, viewer: null } };
  }

  type Action = 'start' | 'steer' | 'stop';

  /**
   * The record a message belongs to, and what it asks for: null for a "stop", and for a reply in the thread
   * of its work, which goes there whatever it names. Changes nothing.
   */
  async function read(written: Ask, action: Action): Promise<{ readonly ask: Ask; readonly place: DirectPlace | null; readonly request: ChatRequest | null; readonly projects: readonly ProjectEntry[] }> {
    const [{ spaceProjects }, projects] = await Promise.all([deps.config(), deps.listProjects()]);
    const lookups = { projects, projectOf: (issueId: string) => deps.resolveProject(issueId), missingHome: deps.missingHome, github: deps.github, withFile: ((written.approved?.withFiles ?? true) && hasLoadableFile(written)) || isQuoteAlone(written.text, written.quote?.text) };
    const { thread, requester, text, direct } = written;
    const named = readGoogleChatRequest(text, { ...lookups, defaultProject: null });
    const place = direct
      ? await locateDirect(
          { action, thread, requester, text, request: named },
          await store.find((record) => record.direct && inSameSpace(written)(record)),
          { projects, now: deps.now(), runningAgentOf: deps.runningAgentOf, isStarting: (key) => chat.isStarting(key) },
        )
      : null;
    const ask = place === null ? written : { ...written, key: place.record.key };
    if (action === 'stop' || (action === 'steer' && place?.by === 'thread' && hasWork(place.record))) return { ask, place, request: null, projects };
    const request = named.kind === 'unresolved' ? readGoogleChatRequest(text, { ...lookups, defaultProject: spaceProjects[ask.space] ?? null }) : named;
    return { ask, place, request, projects };
  }

  /** Google sends a message of a space only for a real mention, so its writer knows how (PAN-8019). */
  async function noteMention({ installationId, space, direct, requester }: Ask): Promise<void> {
    // Only a line of help hangs on it, so it never holds a message back.
    if (!direct) await deps.ties?.mentioned({ provider: 'google-chat', installationId, place: space }, requester).catch(() => undefined);
  }

  async function message(written: Ask, action: Action): Promise<IntegrationHandlerOutcome> {
    if (written.passed?.by === 'owner' && written.direct && action !== 'start' && (await deps.asks.hasOpenCard(written))) {
      chat.received(written);
      return chat.notice(written, GOOGLE_CHAT_TEXT.askOnCard, 'ask_on_card');
    }
    const { ask, place, request, projects } = await read(written, action);
    // Small talk is dropped, so it reaches nothing.
    const confirm = place === null || place.by === 'small_talk' ? null : await reach(written, place);
    if (action === 'stop') return chat.stop(ask);
    if (request === null) return chat.steer(ask);
    const outcome = await chat.start(ask, request, projects);
    if (confirm !== null) chat.notice(ask, GOOGLE_CHAT_TEXT.toAgent(confirm), 'to_agent');
    return outcome;
  }

  async function click(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const answer = parseCardAnswer(ask.text);
    if (answer !== null && ask.passed?.by !== 'owner') return chat.tellPerson(ask, GOOGLE_CHAT_TEXT.askClosed, 'ask_closed');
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
    async handle({ command }, _context, passed): Promise<IntegrationHandlerOutcome> {
      const ask = askOf(command, passed);
      if (ask === null) return { kind: 'failed', reason: 'no_thread' };
      switch (command.action) {
        case 'start':
          await noteMention(ask);
          await chat.firstMention(ask, { known: async () => (await store.find(inSameSpace(ask))).length > 0, label: async () => command.placeName ?? null });
          return message(ask, command.action);
        case 'steer':
        case 'stop':
          await noteMention(ask);
          return message(ask, command.action);
        case 'answer':
          return click(ask);
        default:
          return { kind: 'failed', reason: 'unsupported_action' };
      }
    },
    door: {
      async written(command): Promise<WrittenMessage> {
        const own = askOf(command, null);
        if (own === null || (command.action !== 'start' && command.action !== 'steer')) return NO_MODEL;
        await noteMention(own);
        const { ask, request, projects } = await read(own, command.action);
        const { noModel, target } = await chat.written(ask, request, projects);
        if (noModel) return NO_MODEL;
        const { installationId, space, thread, direct, requester } = own;
        return {
          target,
          place: direct ? { key: `person:${requester}`, label: 'Direct message' } : { key: space, label: command.placeName ?? 'A space' },
          threadKey: `${installationId}|${space}|${direct ? '' : (thread ?? '')}`,
          text: own.text,
          context: async () => ({ ...waitingQuote(own.quote), files: own.files ?? 0 }),
        };
      },
      async tell(command, text): Promise<void> {
        const ask = askOf(command, null);
        if (ask !== null) await chat.tellWriter(ask, text);
      },
      async status(command, status, text) {
        const ask = askOf(command, null);
        if (ask === null) return;
        const how = googleChatStatusPost(deps.api, { ...ask, thread: await threadOf(store, ask) }, { patienceMs: POST_PATIENCE_MS });
        await showGateStatus(deps.status, { provider: 'google-chat', ...ask }, status, text, how);
      },
      current: async () => 'unknown',
      async approved(command, as, passed) {
        const own = askOf(command, passed);
        if (own === null || (command.action !== 'start' && command.action !== 'steer')) return { ok: false, reason: 'Overdeck cannot tell which thread the message is from.' };
        // Only what the card showed goes along. An entry from before PAN-8023 can have a quote that it did not show.
        const quote = own.quote === undefined ? {} : approvedQuote(as.context);
        const written: Ask = { ...own, text: as.text, ...quote, approved: as };
        const { ask, place, request, projects } = await read(written, command.action);
        if (place !== null) await reach(written, place);
        return chat.approved(ask, request, projects);
      },
      loadFile: async ({ installationId, replyTo }, { ref }) => (replyTo.kind === 'google-chat-thread' ? loadGoogleChatFile(deps.api, installationId, replyTo.space, ref) : { why: 'not_loaded' }),
      async postAnswer(command, markdown) {
        const { ask, to } = await answerPlace(command);
        // The same text again is the same post, and an edited one is another.
        const what = `${ask.eventId}:answer:${createHash('sha256').update(markdown).digest('hex').slice(0, 16)}`;
        await deps.api.post(ask.installationId, to, { key: ask.key, what, markdown }, { patienceMs: POST_PATIENCE_MS });
      },
      async postFiles(command, files, { arrived, signal }) {
        const { ask, to } = await answerPlace(command);
        for (const [index, { name, bytes }] of files.entries()) {
          if (index > 0) await unlessAborted(new Promise<void>((resolve) => setTimeout(resolve, PART_PAUSE_MS)), signal);
          // The same file again is the same post, so one whose answer was lost does not appear twice.
          const what = `${ask.eventId}:file:${createHash('sha256').update(`${name}\n`).update(bytes).digest('hex').slice(0, 16)}`;
          await deps.api.postFile(ask.installationId, to, { key: ask.key, what, name, bytes }, { signal }).catch((error: unknown) => {
            throw fileTrouble(error);
          });
          arrived(name);
        }
      },
      // Every post has an id of its own content, so the same one again is no second message.
      mayRepeat: (error) => isGoogleChatTransient(error) || isGoogleChatOffline(error),
    },
    /** A click gets no notice: its card says nothing that is still true. */
    recorded({ command }): void {
      const ask = command.action === 'answer' ? null : askOf(command, null);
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
  const { asks, watch } = createGoogleChatAsks({ api, installs, tied: async () => (await chatTies?.ties.tiedWork('google-chat')) ?? [] });
  const handler = createGoogleChatHandler({ store, api, asks, ties: chatTies?.ties, places: { offer: offerPlace, everybodyAllowed } });
  const unregister = handlers.register(handler);
  const relay = startGoogleChatRelay({ store, api, isStarting: handler.isStarting, asks: watch });
  const untie = chatTies?.register('google-chat', googleChatTiePort(api));
  const closeReactions = chatReactions.register('google-chat', googleChatReactionPort(api));
  const closeRooms = registerChatRooms('google-chat', googleChatRooms({ api, store, installs }));
  return () => {
    unregister();
    closeRooms();
    closeReactions();
    untie?.();
    relay.stop();
  };
}
