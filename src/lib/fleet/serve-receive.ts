/**
 * What happens to a request that an outside caller sends to a published agent over A2A v1.0 (PAN-8206).
 * `serve-publish.ts` holds the publications and the credentials; the route has already checked that the
 * request came in as far as the publication reaches.
 *
 * The credential decides who asks, and nothing in the request does: roles, metadata and sentences that
 * claim to be the owner count for nothing. It is checked at the door, by the rules of the managed bots
 * for each chat, message and tool (PAN-8187), and once more before the answer leaves.
 *
 * One context is one side chat of this caller with the bot (PAN-8188), and one task is one message in it.
 * So a context has its own session, and no caller reaches another one's. The same `messageId` gives the
 * same task again, which is how a sender repeats a request safely.
 *
 * A caller can ask, read its own task and cancel it. There is no method for history, lists, files,
 * approvals or tools. What the bot itself may do for such a caller is limited where the bot asks for it
 * (`authority-effects.ts`): it reads and answers, and no step waits for a yes.
 *
 * Every new message and every refusal of a known caller is one row in the delegation log (PAN-8211),
 * with the caller, the agent, the time and the outcome. The row says how long the message was and never
 * what it said. Polls only move the time of the last access. A caller nobody knows leaves nothing, so
 * that nobody can fill the log from outside.
 */
import { createHash } from 'node:crypto';

import { MANAGED_BOT_REQUEST_MAX, type DelegationLogOutcome } from '@overdeck/contracts';

import {
  getManagedBotChat, getManagedBotChatMessage, isManagedBotChatBusy, listManagedBotChats, managedBotChatAnswerTo,
  type ManagedBotChatMessageRecord, type ManagedBotChatRecord,
} from '../overdeck/managed-bot-chat-records.js';
import { ledgerLog, type LedgerLog } from './log-ledger.js';
import { publishServe, SERVED_VERSION, type ServedCallerRecord, servedPrincipal } from './serve-publish.js';

/** Large enough for the longest message, written with escapes. */
export const SERVED_BODY_MAX_BYTES = 256 * 1024;
/** Requests of one caller in a minute, mostly questions whether a task is ready. */
export const SERVED_REQUESTS_PER_MINUTE = 240;
/** New messages and refusals of one caller in an hour. Each message can start a paid turn. */
export const SERVED_MESSAGES_PER_HOUR = 60;
/** Contexts of one caller that keep a session. The one that was quiet the longest is closed for a new one, and opens again on return. */
export const SERVED_OPEN_CONTEXTS = 5;

interface DoorAnswer { readonly status: number; readonly body: unknown }

/** The chats of the managed bots for one caller (`services/managed-bots/served-door.ts`), which decide again what it may do. */
export interface ServedDoor {
  open(caller: ServedCallerRecord, body: { kind: 'side'; thread: string; title: string; project: string | null }): Promise<DoorAnswer>;
  send(caller: ServedCallerRecord, chatId: string, body: { text: string; operationId: string }): Promise<DoorAnswer>;
  act(caller: ServedCallerRecord, chatId: string, body: { action: 'cancel' | 'interrupt'; message: string } | { action: 'close' | 'reopen'; revision: number }): Promise<DoorAnswer>;
}

export interface ServeReceiveDeps {
  now: () => number;
  door: ServedDoor;
  /** Counts one more under `key`; false when `limit` was reached in this window. */
  perMinute: (key: string, limit: number) => boolean;
  perHour: (key: string, limit: number) => boolean;
  ledger?: Pick<LedgerLog, 'open' | 'admit' | 'refuse'>;
}

export interface ServedCall {
  servedId: string;
  token: string | null;
  /** The header `A2A-Version`. */
  version: string | undefined;
  /** Not called before the credential was checked. */
  read: () => Promise<Buffer | 'too-large' | 'unreadable'>;
}

export interface ServedReply { status: number; body: Record<string, unknown>; retryAfterSeconds?: number }

/** Each refusal has one fixed text. `http` stands for the ones a client reads from the status; the others are JSON-RPC errors. */
const REFUSALS = {
  'unauthorized': { http: 401, rpc: -32000, text: 'This credential is not valid, or not any more. Ask the person who runs this agent for a new one.' },
  'other-agent': { http: 403, rpc: -32000, text: 'This credential is for another agent.' },
  'too-large': { http: 413, rpc: -32600, text: 'The request is too long.' },
  'too-many-requests': { http: 429, rpc: -32000, text: 'Too many requests. Try again later.' },
  'too-many-messages': { http: 429, rpc: -32000, text: 'Too many messages in this hour. Try again later.' },
  'too-much-open': { http: 429, rpc: -32000, text: 'Too much work of yours is still open here. Wait for an answer first.' },
  'not-json': { http: 200, rpc: -32700, text: 'The request is not JSON.' },
  'not-a-request': { http: 200, rpc: -32600, text: 'The request is not one JSON-RPC 2.0 request.' },
  'version': { http: 200, rpc: -32009, text: `This agent speaks A2A ${SERVED_VERSION}. Send the header A2A-Version: ${SERVED_VERSION}.` },
  'unknown-method': { http: 200, rpc: -32601, text: 'This agent has only SendMessage, GetTask and CancelTask. It writes nothing, starts nothing and approves nothing for a caller.' },
  'no-history': { http: 200, rpc: -32004, text: 'This agent lists no tasks and gives out no history. Ask for one task of yours with GetTask.' },
  'no-streaming': { http: 200, rpc: -32004, text: 'This agent does not stream. Send the message with SendMessage and ask for the task with GetTask.' },
  'no-push': { http: 200, rpc: -32003, text: 'This agent sends no notifications. Ask for the task with GetTask.' },
  'not-the-user': { http: 200, rpc: -32602, text: 'A caller can write only as ROLE_USER. Only the person who runs this agent, in their own sign-in, can speak for it or approve a step.' },
  'not-text': { http: 200, rpc: -32005, text: 'This agent takes text only.' },
  'invalid-message': { http: 200, rpc: -32602, text: `A message needs a messageId of at most 200 characters and 1 to ${MANAGED_BOT_REQUEST_MAX} characters of text.` },
  'message-reused': { http: 200, rpc: -32602, text: 'This messageId was used for another message.' },
  'task-ended': { http: 200, rpc: -32004, text: 'This task takes no more messages. Send the message without taskId, in the same context.' },
  'unknown-task': { http: 200, rpc: -32001, text: 'There is no such task.' },
  'unknown-context': { http: 200, rpc: -32602, text: 'There is no such context. Leave contextId out to begin one.' },
  'not-cancelable': { http: 200, rpc: -32002, text: 'This task has ended already.' },
  'unavailable': { http: 200, rpc: -32050, text: 'This agent takes no work now. Nothing was started. Try again later.' },
  'failed': { http: 200, rpc: -32603, text: 'The request could not be finished. Try it again with the same messageId.' },
} as const;
type RefusalCode = keyof typeof REFUSALS;

class Refused extends Error {
  constructor(readonly code: RefusalCode, /** False for what a correct client does too, so the log does not fill with it. */ readonly isLogged = true) {
    super(code);
  }
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const codeOf = ({ body }: DoorAnswer): string | null => (isObject(body) && typeof body['code'] === 'string' ? body['code'] : null);

/** What the managed bots answered, as this caller may read it. */
function refusedBy(answer: DoorAnswer): Refused {
  switch (codeOf(answer)) {
    case 'operation-reused': return new Refused('message-reused');
    case 'too-many-waiting': case 'too-many-jobs': return new Refused('too-much-open');
    case 'bot-unavailable': case 'project-not-allowed': case 'not-allowed': case 'unknown-chat': return new Refused('unavailable');
    default: return new Refused('failed');
  }
}

/** The side chat behind a context, when it is this caller's. */
function contextOf(caller: ServedCallerRecord, id: unknown): ManagedBotChatRecord | null {
  const chat = typeof id === 'string' ? getManagedBotChat(id) : null;
  return chat && chat.botId === caller.botId && chat.owner.kind === 'a2a' && chat.owner.id === caller.id ? chat : null;
}

/** The message behind a task. A task of somebody else is as unknown as one that never was, but the log has it. */
function taskOf(caller: ServedCallerRecord, id: unknown): ManagedBotChatMessageRecord {
  const message = typeof id === 'string' ? getManagedBotChatMessage(id) : null;
  if (message?.from !== 'person' || !contextOf(caller, message.chatId)) throw new Refused('unknown-task', message !== null);
  return message;
}

const STATES = {
  waiting: 'SUBMITTED', sending: 'WORKING', running: 'WORKING', answered: 'COMPLETED', failed: 'FAILED', unknown: 'FAILED', cancelled: 'CANCELED',
} as const;

function taskView(id: string, nowMs: number): Json {
  const { chatId, status, code } = getManagedBotChatMessage(id)!;
  const answer = status === 'answered' ? managedBotChatAnswerTo(id) : null;
  const state = status === null || (status === 'answered' && answer === null) ? 'FAILED' : STATES[status];
  // The codes of the managed bots stay here: they say things about this computer.
  const note = state === 'FAILED' ? (status === 'unknown' ? 'It is not known whether the agent got this message.' : 'The agent could not finish this.')
    : state === 'SUBMITTED' && code === 'bot-unavailable' ? 'The agent takes no work now. It goes on when it is back.' : null;
  return {
    id, contextId: chatId,
    status: {
      state: `TASK_STATE_${state}`, timestamp: new Date(nowMs).toISOString(),
      ...(note === null ? {} : { message: { messageId: `${id}-note`, role: 'ROLE_AGENT', contextId: chatId, taskId: id, parts: [{ text: note }] } }),
    },
    ...(answer === null ? {} : { artifacts: [{ artifactId: answer.id, parts: [{ text: answer.text }] }] }),
  };
}

/** The text of a message. Everything else in it is a claim of the caller, and is ignored or refused. */
function textOf(message: unknown): { text: string; messageId: string } {
  if (!isObject(message)) throw new Refused('invalid-message');
  const { role, parts, messageId } = message;
  if (role !== 'ROLE_USER') throw new Refused('not-the-user');
  if (!Array.isArray(parts) || parts.length === 0) throw new Refused('invalid-message');
  const texts = parts.map((part: unknown) => {
    if (!isObject(part) || typeof part['text'] !== 'string') throw new Refused('not-text');
    return part['text'];
  });
  const text = texts.join('\n\n');
  if (text.trim() === '' || text.length > MANAGED_BOT_REQUEST_MAX || typeof messageId !== 'string' || messageId === '' || messageId.length > 200) throw new Refused('invalid-message');
  return { text, messageId };
}

/** Makes sure that one more context of this caller may have a session. */
async function makeRoom(caller: ServedCallerRecord, door: ServedDoor): Promise<void> {
  // The one with the newest message comes first.
  const open = listManagedBotChats(servedPrincipal(caller)).filter(({ closedAtMs }) => closedAtMs === null);
  if (open.length < SERVED_OPEN_CONTEXTS) return;
  const quiet = open.reverse().find(({ id }) => !isManagedBotChatBusy(id));
  if (!quiet || (await door.act(caller, quiet.id, { action: 'close', revision: quiet.revision })).status >= 300) throw new Refused('too-much-open');
}

async function sendMessage(caller: ServedCallerRecord, params: Json, { door }: ServeReceiveDeps): Promise<{ taskId: string; isNew: boolean }> {
  const { message, configuration } = params;
  const { text, messageId } = textOf(message);
  const { contextId, taskId } = message as Json;
  if (isObject(configuration) && configuration['taskPushNotificationConfig'] !== undefined) throw new Refused('no-push');
  if (taskId !== undefined) {
    taskOf(caller, taskId);
    throw new Refused('task-ended');
  }
  // The caller is in it, because the numbers of messages are unique only for each sender.
  const operationId = createHash('sha256').update(JSON.stringify([caller.id, messageId])).digest('hex');
  let chatId: string;
  if (contextId !== undefined) {
    const context = contextOf(caller, contextId);
    if (!context) throw new Refused('unknown-context');
    chatId = context.id;
  } else {
    const thread = `a2a:${operationId}`;
    // A repeated first message finds the context that it began.
    const begun = listManagedBotChats(servedPrincipal(caller)).some(({ threadKey }) => threadKey === `thread:${thread}`);
    if (!begun) await makeRoom(caller, door);
    const opened = await door.open(caller, { kind: 'side', thread, title: caller.label, project: caller.project });
    if (opened.status >= 300) throw refusedBy(opened);
    chatId = (opened.body as { chat: { id: string } }).chat.id;
  }
  let sent = await door.send(caller, chatId, { text, operationId });
  if (codeOf(sent) === 'chat-closed') {
    await makeRoom(caller, door);
    const reopened = await door.act(caller, chatId, { action: 'reopen', revision: getManagedBotChat(chatId)!.revision });
    if (reopened.status >= 300) throw refusedBy(reopened);
    sent = await door.send(caller, chatId, { text, operationId });
  }
  if (sent.status >= 300) throw refusedBy(sent);
  const { message: stored, replayed } = sent.body as { message: { id: string }; replayed: boolean };
  return { taskId: stored.id, isNew: !replayed };
}

async function cancelTask(caller: ServedCallerRecord, id: unknown, { door }: ServeReceiveDeps): Promise<string> {
  const { id: message, chatId, status } = taskOf(caller, id);
  if (status === 'cancelled') return message;
  if (status === 'answered' || status === 'failed' || status === null) throw new Refused('not-cancelable', false);
  const action = status === 'sending' || status === 'running' ? 'interrupt' : 'cancel';
  const done = await door.act(caller, chatId, { action, message });
  // It moved on in between, so a second try finds what it is now.
  if (done.status >= 300) throw new Refused(codeOf(done) === 'too-late' ? 'not-cancelable' : 'failed', false);
  return message;
}

/** Opens the row of one request in the log. `what` is a fixed text or a length, never a word of the caller. */
function record(caller: ServedCallerRecord, servedId: string, what: string, ledger: Pick<LedgerLog, 'open'>): string | null {
  const served = publishServe.live(servedId);
  return ledger.open({
    direction: 'received', route: 'a2a', parentId: null, caller: servedPrincipal(caller), callerModel: null, projectKey: caller.project, issueId: null,
    target: { kind: 'bot', id: served?.botId ?? servedId, label: served?.name ?? 'an agent that is not published any more' }, capabilities: [],
    selection: { kind: 'override', rule: 'served-agent', ruleVersion: 1, override: null, candidates: [], routeRef: null }, task: what,
  });
}

/** Takes one request of an outside caller and answers it. */
export async function receiveServe(call: ServedCall, deps: ServeReceiveDeps): Promise<ServedReply> {
  const { now, ledger = ledgerLog } = deps;
  let rpcId: string | number | null = null;
  const refusal = (code: RefusalCode): ServedReply => {
    const { http, rpc, text } = REFUSALS[code];
    return {
      status: http, body: { jsonrpc: '2.0', id: rpcId, error: { code: rpc, message: text } },
      ...(http === 429 ? { retryAfterSeconds: code === 'too-many-messages' ? 600 : 60 } : {}),
    };
  };
  const caller = publishServe.callerOf(call.token, now());
  if (!caller) return refusal('unauthorized');
  if (!deps.perMinute(caller.id, SERVED_REQUESTS_PER_MINUTE)) return refusal('too-many-requests');

  /** What the log keeps about this request besides who and when. */
  let what = 'A request';
  const answer = async (): Promise<ServedReply> => {
    if (caller.servedId !== call.servedId) throw new Refused('other-agent');
    publishServe.noteUse(caller.id, now());
    const body = await call.read();
    if (body === 'too-large') throw new Refused('too-large');
    let request: unknown;
    try {
      request = body === 'unreadable' ? undefined : JSON.parse(body.toString('utf8'));
    } catch {
      request = undefined;
    }
    if (request === undefined) throw new Refused('not-json');
    if (!isObject(request)) throw new Refused('not-a-request');
    const { jsonrpc, id, method, params = {} } = request;
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !isObject(params) || (typeof id !== 'string' && typeof id !== 'number')) throw new Refused('not-a-request');
    rpcId = id;
    if (call.version !== SERVED_VERSION) throw new Refused('version');

    let result: Json;
    switch (method) {
      case 'SendMessage': {
        what = 'A message';
        const parts = isObject(params['message']) ? params['message']['parts'] : null;
        if (Array.isArray(parts)) what = `A message of ${parts.reduce((sum: number, part) => sum + (isObject(part) && typeof part['text'] === 'string' ? part['text'].length : 0), 0)} characters`;
        if (!deps.perHour(caller.id, SERVED_MESSAGES_PER_HOUR)) throw new Refused('too-many-messages', false);
        const { taskId, isNew } = await sendMessage(caller, params, deps);
        if (isNew) ledger.admit(record(caller, call.servedId, what, ledger), taskId);
        result = { task: taskView(taskId, now()) };
        break;
      }
      case 'GetTask': {
        what = 'A question about a task';
        result = taskView(taskOf(caller, params['id']).id, now());
        break;
      }
      case 'CancelTask': {
        what = 'A request to cancel a task';
        result = taskView(await cancelTask(caller, params['id'], deps), now());
        break;
      }
      case 'ListTasks': throw new Refused('no-history');
      case 'SendStreamingMessage': case 'SubscribeToTask': throw new Refused('no-streaming');
      default: throw new Refused('unknown-method');
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result } };
  };

  let reply: ServedReply;
  try {
    reply = await answer();
  } catch (error) {
    if (!(error instanceof Refused)) console.error(`[a2a] a request of ${caller.id} failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    const refused = error instanceof Refused ? error : new Refused('failed');
    // A message was counted already. Other refusals count here, so that a caller cannot fill the log with them.
    if (refused.isLogged && (what.startsWith('A message') || deps.perHour(caller.id, SERVED_MESSAGES_PER_HOUR))) {
      ledger.refuse(record(caller, call.servedId, what, ledger), refused.code, REFUSALS[refused.code].text);
    }
    reply = refusal(refused.code);
  }
  // Something else ran in between, so the access may be gone. Then the caller learns nothing more, also no answer that is ready.
  return publishServe.callerOf(call.token, now()) === null ? refusal('unauthorized') : reply;
}

const OUTCOMES: Partial<Record<NonNullable<ManagedBotChatMessageRecord['status']>, DelegationLogOutcome>> = { answered: 'completed', failed: 'failed', cancelled: 'canceled', unknown: 'unknown-delivery' };

/** Ends the rows whose message has ended. The log asks for it before it is read, because a caller may never come back for its answer. */
export function settleServed(ledger: Pick<LedgerLog, 'receivedOverA2a' | 'ended'> = ledgerLog): void {
  for (const id of ledger.receivedOverA2a()) {
    const message = getManagedBotChatMessage(id);
    const outcome = message === null ? 'lost' : message.status === null ? undefined : OUTCOMES[message.status];
    if (outcome === undefined) continue;
    const answer = message && managedBotChatAnswerTo(message.id);
    const answeredAt = answer && getManagedBotChatMessage(answer.id)?.createdAtMs;
    ledger.ended(id, outcome, answeredAt ? new Date(answeredAt).toISOString() : null);
  }
}
