/**
 * PAN-8188: takes the messages of a chat to the linked computer its bot lives on, and the answers back. Part of the driver
 * in `chats-resume.ts`; the door over there is `chats-host.ts`.
 *
 * The queue stays here. While that computer is away, a message waits here as `host-offline`, and cancelling it is final,
 * because nothing has left yet. When it is back, the message is taken with a new attempt number and sent. The other side keeps
 * each attempt once, so a request without an answer is simply asked about again.
 *
 * A stop is a row of its own (`managed_bot_host_stops`) and goes before everything else of the chat.
 */
import type { ManagedBotChatMessageStatus, ManagedBotProfile, ManagedBotRuntime } from '@overdeck/contracts';

import { LinkUnavailableError, linkFetch } from '../../../../lib/anywhere/link-client.js';
import { confirmManagedBotBoundary, managedBotJobAccess } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import {
  claimManagedBotChatMessage,
  dropManagedBotHostStop,
  getManagedBotChat,
  listManagedBotHostStops,
  listSentManagedBotChatMessages,
  type ManagedBotChatMessageRecord,
  type ManagedBotChatRecord,
  moveManagedBotChatMessage,
  setManagedBotChatRuntime,
} from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { managedBotEffectsLeft } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import { managedBotSkillsInChat } from '../../../../lib/overdeck/managed-bot-handoff-records.js';
import { bindManagedBotChatJob } from './chats-binding.js';
import { readManagedBotChatFile } from './chats-files.js';

/** One message of a chat, for the computer of its bot. */
export interface ManagedBotAwayTurn {
  /** The job at the computer that keeps the bot. Everything of one thread goes to one session. */
  readonly thread: string;
  readonly title: string;
  readonly projectKey: string | null;
  readonly runtime: ManagedBotRuntime;
  readonly bot: { readonly id: string; readonly name: string; readonly purpose: string; readonly skills: readonly string[] };
  /** What everybody in the chat may read. It is used only when the thread is new here. */
  readonly earlier: readonly { readonly from: 'person' | 'bot'; readonly author: string | null; readonly text: string }[];
  readonly message: { readonly id: string; readonly attempt: number; readonly author: string; readonly text: string; readonly files: readonly { readonly name: string; readonly type: string; readonly contentBase64: string }[] };
  /** What the session may be told now, when that is more than the profile (`managed-bot-context.ts`). The notes themselves stay here. */
  readonly context?: string;
  /** Into the turn that runs, when there is one that takes it. */
  readonly steer: boolean;
}

export interface ManagedBotAwayStop {
  readonly thread: string;
  readonly messages: readonly { readonly id: string; readonly attempt: number }[];
  /** Nothing more comes for this thread. */
  readonly over: boolean;
}

export interface ManagedBotAwayState {
  readonly status: ManagedBotChatMessageStatus;
  readonly code: string | null;
  /** Messages that went into one turn over there have the same one. */
  readonly reply: { readonly id: string; readonly text: string } | null;
}

/** `away`: nothing was sent, because the computer cannot be reached. A request that may have arrived throws. */
export type ManagedBotHostRequest = (hostId: string, method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ readonly status: number; readonly json: unknown } | 'away'>;

export interface ManagedBotAwayDeps {
  now: () => number;
  toHost: ManagedBotHostRequest;
}

/** What the driver does the same way for every chat. */
export interface ManagedBotAwayDriver {
  end(messages: readonly ManagedBotChatMessageRecord[], status: 'failed' | 'unknown', code: string): void;
  wait(message: ManagedBotChatMessageRecord, code: string): void;
  /** `operationId`: the same for every message that has this answer. */
  relay(chat: ManagedBotChatRecord, messages: readonly ManagedBotChatMessageRecord[], text: string, operationId: string): Promise<number>;
  abandon(chat: ManagedBotChatRecord, code: string): Promise<void>;
  earlier(chat: ManagedBotChatRecord, before: number): ManagedBotAwayTurn['earlier'];
  context(jobId: string): Promise<string | null>;
}

const TURNS = '/api/machines/work/bot-turns';
const TICK_MS = 2_000;
const AWAY_MS = 5_000;
const PAUSED_MS = 30_000;
const ASK_TIMEOUT_MS = 10_000;
/** A message can carry files. */
const SEND_TIMEOUT_MS = 60_000;
const STOPS_SENT = 20;
const EFFECTS_RESERVE = 5;

/** A code from the other computer is shown to people here, so it has to look like one. */
const codeOf = (json: unknown): string | null => {
  const code = (json as { code?: unknown } | null)?.code;
  // It does not know a field of the message.
  if (code === 'invalid-request') return 'host-too-old';
  return typeof code === 'string' && /^[a-z][a-z-]{1,40}$/.test(code) ? code : null;
};
const ANSWER_ID = /^mbm_[0-9a-f]{32}$/;
const STATES: ReadonlySet<unknown> = new Set(['waiting', 'sending', 'running', 'answered', 'failed', 'unknown', 'cancelled']);

export function awayManagedBotChats(driver: ManagedBotAwayDriver, deps: ManagedBotAwayDeps) {
  /** It changes nothing over there, so a question that got lost is as good as one that never left. */
  const askAbout = ({ id }: ManagedBotChatMessageRecord, attempt: number, chat: ManagedBotChatRecord) =>
    deps.toHost(chat.hostId, 'GET', `${TURNS}/${id}?attempt=${attempt}`).catch((): 'away' => 'away');

  async function send(chat: ManagedBotChatRecord, bot: ManagedBotProfile, message: ManagedBotChatMessageRecord, steer: boolean) {
    const context = await driver.context(chat.jobId!).catch((error: unknown) => {
      console.error(`[managed-bot-chats] ${chat.id}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    // The bot must not work without its instructions.
    if (context === undefined) return { status: 409, json: { code: 'start-failed' } };
    const files = [];
    let { text } = message;
    for (const { id, name } of message.files) {
      const file = await readManagedBotChatFile(id);
      if (file) files.push({ name: file.name, type: file.type, contentBase64: file.bytes.toString('base64') });
      else text += `\n\n(The file ${name} could not be read.)`;
    }
    const turn: ManagedBotAwayTurn = {
      thread: chat.jobId!, title: chat.title ?? 'New chat', projectKey: chat.projectKey, runtime: chat.runtime, steer, ...(context === null ? {} : { context }),
      bot: { id: bot.id, name: bot.name, purpose: bot.purpose, skills: managedBotSkillsInChat(bot.skills, chat.id) }, earlier: driver.earlier(chat, message.seq),
      message: { id: message.id, attempt: message.attempt, author: message.author?.label ?? 'Overdeck', text, files },
    };
    return deps.toHost(chat.hostId, 'POST', TURNS, turn);
  }

  /** Notes what the other computer says about a message it may have. Null: it has the final answer in `reply`. */
  function note(message: ManagedBotChatMessageRecord, answer: { status: number; json: unknown }): NonNullable<ManagedBotAwayState['reply']> | null {
    const { status, code, reply } = (answer.json ?? {}) as Partial<ManagedBotAwayState>;
    if (answer.status >= 500) return null;
    if (answer.status >= 300 || !STATES.has(status)) {
      driver.end([message], 'failed', codeOf(answer.json) ?? 'host-refused');
      return null;
    }
    switch (status!) {
      case 'answered':
        if (typeof reply?.text === 'string' && ANSWER_ID.test(reply.id)) return reply;
        driver.end([message], 'failed', codeOf({ code }) ?? 'answer-refused');
        return null;
      case 'failed': case 'cancelled':
        driver.end([message], 'failed', codeOf({ code }) ?? 'stopped');
        return null;
      case 'unknown':
        driver.end([message], 'unknown', codeOf({ code }) ?? 'cannot-tell');
        return null;
      case 'running':
        moveManagedBotChatMessage(message.id, ['sending', 'running'], 'running', null);
        return null;
      case 'waiting': case 'sending':
        // It lost its agent over there and waits for the next one.
        moveManagedBotChatMessage(message.id, ['sending', 'running'], 'sending', codeOf({ code }));
        return null;
    }
  }

  async function advance(chat: ManagedBotChatRecord, bot: ManagedBotProfile, messages: readonly ManagedBotChatMessageRecord[]): Promise<number> {
    const access = managedBotJobAccess(chat.jobId ?? '', deps.now());
    if (!access.ok && access.code !== 'bot-unavailable') {
      driver.end(messages, 'failed', access.code);
      await driver.abandon(chat, access.code);
      return 0;
    }
    const turns = new Map<string, { text: string; messages: ManagedBotChatMessageRecord[] }>();
    for (const message of messages) {
      let answer = await askAbout(message, message.attempt, chat);
      if (answer !== 'away' && codeOf(answer.json) === 'unknown-turn') {
        if (message.status === 'running') {
          driver.end([message], 'unknown', 'cannot-tell');
          continue;
        }
        const sent = await send(chat, bot, message, false).catch(() => null);
        if (sent === null) return TICK_MS;
        answer = sent;
      }
      if (answer === 'away') {
        for (const { id, status } of messages) moveManagedBotChatMessage(id, [status!], status!, 'host-offline');
        return AWAY_MS;
      }
      const reply = note(message, answer);
      if (reply === null) continue;
      const turn = turns.get(reply.id) ?? { text: reply.text, messages: [] };
      turns.set(reply.id, { ...turn, messages: [...turn.messages, message] });
    }
    // One answer for each turn over there. A message that was asked about just before its turn ended comes with the next look:
    // the broker knows the operation id by then, and the chat gets no second answer.
    let delay = [...turns.values()].flatMap((turn) => turn.messages).length === messages.length ? 0 : TICK_MS;
    for (const [id, turn] of turns) delay = Math.max(delay, await driver.relay(chat, turn.messages, turn.text, `${chat.jobId}_${id}`));
    return delay;
  }

  /** Takes the message and sends it. `away` puts it back, because nothing has left. */
  async function give(chat: ManagedBotChatRecord, bot: ManagedBotProfile, waiting: ManagedBotChatMessageRecord, steer: boolean): Promise<'given' | 'away' | 'gone'> {
    if (!claimManagedBotChatMessage(waiting.id, { conversation: chat.conversation!, baseline: null, beside: steer }, deps.now())) return 'gone';
    const message = { ...waiting, attempt: waiting.attempt + 1 };
    // Without an answer it stays `sending`, and the next look asks what became of it.
    const answer = await send(chat, bot, message, steer).catch(() => null);
    if (answer === 'away') {
      moveManagedBotChatMessage(message.id, ['sending'], 'waiting', 'host-offline');
      return 'away';
    }
    if (answer !== null) note(message, answer);
    return 'given';
  }

  async function handOver(before: ManagedBotChatRecord, bot: ManagedBotProfile, message: ManagedBotChatMessageRecord): Promise<number> {
    if (bot.status !== 'active') {
      driver.wait(message, 'bot-unavailable');
      return PAUSED_MS;
    }
    const runtime = before.kind === 'home' ? bot.runtime : before.runtime;
    const isOther = (['harness', 'model', 'effort'] as const).some((key) => before.runtime[key] !== runtime[key]);
    if (before.jobId !== null && (isOther || !managedBotJobAccess(before.jobId, deps.now()).ok || managedBotEffectsLeft(before.jobId) <= EFFECTS_RESERVE)) {
      // The next look tells the other computer first that this session is over.
      await driver.abandon(before, 'agent-changed');
      return 0;
    }
    if (isOther) setManagedBotChatRuntime(before.id, runtime);
    // Asked before the message is taken: while the computer is away it stays cancellable.
    const reached = await askAbout(message, message.attempt + 1, before);
    if (reached === 'away') {
      driver.wait(message, 'host-offline');
      return AWAY_MS;
    }
    if (reached.status >= 500) return AWAY_MS;
    if (codeOf(reached.json) !== 'unknown-turn') {
      driver.end([message], 'failed', reached.status === 404 ? 'host-too-old' : codeOf(reached.json) ?? 'host-refused');
      return 0;
    }
    if (before.jobId === null) {
      const bound = bindManagedBotChatJob(before.id, { messageId: message.id, request: message.text }, (jobId) => `@${before.hostId}/${jobId}`, deps.now());
      if (!bound.ok) {
        if (bound.code !== 'already-started') driver.end([message], 'failed', bound.code);
        return 0;
      }
      // No session works on this job here. Only this server speaks for it, and the session over there has a boundary of its own.
      confirmManagedBotBoundary({ kind: 'conversation', id: bound.conversation });
    }
    return await give(getManagedBotChat(before.id)!, bot, message, false) === 'away' ? AWAY_MS : TICK_MS;
  }

  return {
    /** One look at the chat. Returns after how long to look again; null when nothing has to move on. */
    async step(chat: ManagedBotChatRecord, bot: ManagedBotProfile, open: readonly ManagedBotChatMessageRecord[]): Promise<number | null> {
      for (const stop of listManagedBotHostStops(chat.id)) {
        const body: ManagedBotAwayStop = { thread: stop.jobId, over: stop.over, messages: listSentManagedBotChatMessages(chat.id, STOPS_SENT) };
        const answer = await deps.toHost(chat.hostId, 'POST', `${TURNS}/stop`, body).catch(() => null);
        if (answer === null || answer === 'away' || answer.status >= 500) {
          for (const message of open) if (message.status === 'waiting') driver.wait(message, 'host-offline');
          return AWAY_MS;
        }
        dropManagedBotHostStop(stop);
      }
      if (open.length === 0) return null;
      const withAgent = open.filter(({ status }) => status !== 'waiting');
      return withAgent.length > 0 ? advance(chat, bot, withAgent) : handOver(chat, bot, open[0]!);
    },

    /** Sends a waiting message into the turn that runs. False when it still waits. */
    steer: async (chat: ManagedBotChatRecord, bot: ManagedBotProfile, message: ManagedBotChatMessageRecord): Promise<boolean> => await give(chat, bot, message, true) === 'given',
  };
}

export const defaultManagedBotHostRequest: ManagedBotHostRequest = async (hostId, method, path, body) => {
  try {
    return await linkFetch(hostId, path, { method, body, actor: 'operator', signal: AbortSignal.timeout(method === 'GET' ? ASK_TIMEOUT_MS : SEND_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof LinkUnavailableError) return 'away';
    throw error;
  }
};
