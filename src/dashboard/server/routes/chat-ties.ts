/**
 * `/api/anywhere/chat-ties` (PAN-7880 WI-3): which conversation answers in a Slack channel or a Google Chat
 * space. Settings, the conversation and `pan integrations` call these routes.
 *
 * Admin only (no `route-scopes.ts` row, D-15) and by default not over a channel, like
 * `anywhere-integrations.ts`: a tie opens the way into a conversation, so no agent may make one. A peer
 * dashboard changes nothing, because the ties live in the memory of the main one.
 *
 * `GET` lists the ties with the conversation each one means now and the messages that wait for it (PAN-8249); it is empty while this machine is not
 * signed in to overdeck.ai. `POST` makes one, on the installation's target machine. `conversation` is a name
 * or `conv/<id>`. The conversation the place has already keeps the tie with its waiting messages; another
 * one needs `replace` (D-14) and starts a new tie. `DELETE …/:id` ends one. Each thread whose messages went
 * with a tie then hears that its place is not connected any more.
 *
 * `GET …/:id/answers` lists the last answers of the conversation behind a Google Chat space, and `POST` there
 * with the id of one posts it again, alone and as a new message of the space (PAN-7990).
 *
 * Log lines carry the route and an error code only.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { GOOGLE_CHAT_SPACE_ID_RE, SLACK_CHANNEL_ID_RE } from '../../../lib/config-yaml/integrations.js';
import { conversationStoppedSince } from '../../../lib/overdeck/conversation-stop-marks.js';
import { resolveTiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import { getConversationById, getConversationByName, isAgentConversationName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { peerWords } from '../../../lib/trial/shared-things.js';
import { readTieAnswers, type TieAnswerRow } from '../services/chat-tie-resend.js';
import { currentChatTies, type ChatTieRunner, type Resent } from '../services/chat-tie-runner.js';
import { firstWords } from '../services/chat-tie-text.js';
import type { ChatTie, ChatTieProvider, TiePlace } from '../services/chat-ties.js';
import { currentDirectoryClient } from '../services/directory-client.js';
import { listGoogleChatSpaces } from '../services/google-chat-lists.js';
import { currentIntegrationInstalls } from '../services/integration-installs.js';
import { INTEGRATION_OFFLINE_MESSAGE } from '../services/integration-requests.js';
import { INTEGRATION_NAME_MAX_CHARS, INTEGRATION_USER_ID_RE } from '../services/linear-agent-api.js';
import { CONTROL_CHARS, errorAnswer, isRecord, json, onTargetMachine, parseJsonBody, refuse } from './anywhere-integrations.js';

/** A message that waits for its turn. */
export interface ChatTieWaiting {
  /** When it came, as ISO text. */
  readonly at: string;
  readonly writer: string;
  /** Its first words; empty for a message with nothing but files. */
  readonly words: string;
}

export interface ChatTieRow extends TiePlace {
  readonly id: string;
  readonly placeLabel: string;
  /** What the tie means now: a successor after `/clear` or a handoff. Null when it can answer no more. */
  readonly conversation: { readonly name: string; readonly id: number; readonly title: string } | null;
  /** `stopped`: the operator stopped it on purpose, so a message does not start it again. */
  readonly state: 'ok' | 'archived' | 'stopped' | 'gone';
  /** How many messages wait for their turn. */
  readonly waiting: number;
  /** Those messages, oldest first. Nothing in the place says that they wait. */
  readonly queue: readonly ChatTieWaiting[];
}

export interface ChatTiesResponse {
  readonly ties: readonly ChatTieRow[];
}

export interface ChatTieResponse {
  readonly tie: ChatTieRow;
}

export interface ChatTieAnswersResponse {
  readonly answers: readonly TieAnswerRow[];
}

export interface ChatTieSentResponse {
  readonly posted: true;
}

const ROUTE = '/api/anywhere/chat-ties';
const PLACE_IDS: Readonly<Record<ChatTieProvider, RegExp>> = { slack: SLACK_CHANNEL_ID_RE, 'google-chat': GOOGLE_CHAT_SPACE_ID_RE };
const PLACE_NAMES: Readonly<Record<ChatTieProvider, string>> = { slack: 'channel', 'google-chat': 'space' };
const BAD_BODY =
  'The body must be { "provider": "slack" or "google-chat", "installationId", "place": a channel or space id, "placeLabel": its name, "conversation": a name or conv/<id>, "replace"?: true or false }';
const DIRECT_MESSAGE = 'A direct message cannot be connected. Choose a channel or a space that Overdeck is in.';

const titleOf = ({ title, name }: LegacyConversation): string => title ?? name;

function rowOf(tie: ChatTie, queue: readonly ChatTieWaiting[]): ChatTieRow {
  const { id, provider, installationId, place, placeLabel } = tie;
  const row = { id, provider, installationId, place, placeLabel, waiting: queue.length, queue };
  const resolved = resolveTiedConversation(tie.conversation);
  if (resolved.kind !== 'ok') return { ...row, conversation: null, state: resolved.kind === 'archived' ? 'archived' : 'gone' };
  const { conversation } = resolved;
  return {
    ...row,
    conversation: { name: conversation.name, id: conversation.id, title: titleOf(conversation) },
    state: conversationStoppedSince(conversation.name, 0) ? 'stopped' : 'ok',
  };
}

async function rowsOf({ ties }: ChatTieRunner): Promise<readonly ChatTieRow[]> {
  const messages = await ties.messages();
  const queue = (tieId: string): ChatTieWaiting[] =>
    messages
      .filter(({ message }) => message.tieId === tieId && message.state === 'waiting')
      .map(({ message: { at, writer, text } }) => ({ at: new Date(at).toISOString(), writer: writer.name, words: firstWords(text) }));
  return (await ties.all()).map((tie) => rowOf(tie, queue(tie.id)));
}

interface Wanted extends TiePlace {
  readonly placeLabel: string;
  readonly conversation: string;
  readonly replace: boolean;
}

function wantedOf(body: unknown): Wanted | null {
  if (!isRecord(body)) return null;
  const { provider, installationId, place, placeLabel, conversation, replace = false } = body;
  if ((provider !== 'slack' && provider !== 'google-chat') || typeof replace !== 'boolean') return null;
  if (typeof installationId !== 'string' || !INTEGRATION_USER_ID_RE.test(installationId)) return null;
  if (typeof place !== 'string' || !PLACE_IDS[provider].test(place)) return null;
  if (typeof placeLabel !== 'string' || placeLabel.trim() === '' || placeLabel.length > INTEGRATION_NAME_MAX_CHARS || CONTROL_CHARS.test(placeLabel)) return null;
  if (typeof conversation !== 'string' || conversation === '') return null;
  return { provider, installationId, place, placeLabel, conversation, replace };
}

function conversationOf(reference: string): LegacyConversation | null {
  const id = /^conv\/(\d{1,15})$/.exec(reference)?.[1];
  return id === undefined ? getConversationByName(reference) : getConversationById(Number(id));
}

/** The rows that cannot answer in a chat place: a copy, a lane, or an agent that works for the pipeline. */
function canAnswer({ origin, laneKey, laneRole, name }: LegacyConversation): boolean {
  return origin === 'local' && laneKey === null && laneRole === null && !isAgentConversationName(name);
}

/** A Slack id says that it is a direct message; Google's does not, so the connection's list decides. */
async function isDirectMessage({ provider, installationId, place }: TiePlace): Promise<boolean> {
  if (provider === 'slack') return place.startsWith('D');
  const { spaces, truncated } = await listGoogleChatSpaces({ directory: currentDirectoryClient() }, installationId);
  return !truncated && !spaces.some(({ id }) => id === place);
}

/** The refusal of a write in a peer dashboard or while signed out, else the running ties. */
function writable(): ChatTieRunner | HttpServerResponse.HttpServerResponse {
  if (isPeerDashboardProcess()) return json({ error: peerWords('Change this on the main dashboard'), code: 'peer' }, 503);
  return currentChatTies() ?? json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
}

async function connectAnswer(runner: ChatTieRunner, body: unknown): Promise<HttpServerResponse.HttpServerResponse> {
  const wanted = wantedOf(body);
  if (wanted === null) return json({ error: BAD_BODY, code: 'bad_request' }, 400);
  const { replace, conversation: reference, ...place } = wanted;
  const asked = conversationOf(reference);
  if (asked === null) return json({ error: 'No conversation has that name or number on this machine', code: 'unknown_conversation' }, 404);
  const now = resolveTiedConversation(asked.name);
  if (now.kind !== 'ok' || !canAnswer(now.conversation)) {
    return json({ error: 'That conversation is archived, or it belongs to a lane, an agent or another machine. Choose another one.', code: 'conversation_unusable' }, 409);
  }
  const { conversation } = now;
  const installs = currentIntegrationInstalls();
  if (!installs) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const what = `connect a conversation to this ${PLACE_NAMES[place.provider]}`;
  return onTargetMachine(installs, { provider: place.provider, workspaceId: place.installationId, what }, async () => {
    if (await isDirectMessage(place)) return json({ error: DIRECT_MESSAGE, code: 'bad_request' }, 400);
    const meansIt = (name: string) => {
      const other = resolveTiedConversation(name);
      return other.kind === 'ok' && other.conversation.id === conversation.id;
    };
    const result = await runner.ties.connect({ ...place, conversation: conversation.name }, replace, meansIt);
    if (result.kind === 'place_tied') {
      const other = resolveTiedConversation(result.tie.conversation);
      const row = other.kind === 'ok' ? other.conversation : getConversationByName(result.tie.conversation);
      const title = row === null ? result.tie.conversation : titleOf(row);
      return json({ error: `This ${PLACE_NAMES[place.provider]} is already connected to "${title}". Replace that connection to connect it here.`, code: 'place_tied', title }, 409);
    }
    // Not awaited: the tie has changed, and a slow provider is no reason to wait.
    if (result.replaced !== null) void runner.disconnected(result.replaced);
    const row = (await rowsOf(runner)).find(({ id }) => id === result.tie.id) ?? rowOf(result.tie, []);
    return json({ tie: row } satisfies ChatTieResponse);
  });
}

async function endAnswer(runner: ChatTieRunner, id: string): Promise<HttpServerResponse.HttpServerResponse> {
  const ended = await runner.ties.end(id);
  if (ended === null) return json({ error: 'That place is not connected any more', code: 'unknown_tie' }, 404);
  void runner.disconnected(ended);
  return json({ ties: await rowsOf(runner) } satisfies ChatTiesResponse);
}

/** Why an answer was not sent again, or may not have been. */
const NOT_SENT: Readonly<Record<Exclude<Resent, 'posted'>, { readonly status: number; readonly error: string }>> = {
  off: { status: 409, error: 'Google Chat requests are off on this machine. Connect Google Chat again in Settings → Anywhere → Integrations.' },
  offline: { status: 503, error: INTEGRATION_OFFLINE_MESSAGE },
  unsure: { status: 502, error: 'Google Chat did not confirm the post. Look in the space before you send it again.' },
  refused: { status: 502, error: 'Google Chat refused the post. Check that Overdeck is still in the space.' },
};

/** The answers of the conversation behind the tie. With `answer`, the id of one, it is posted instead. */
async function answersAnswer(runner: ChatTieRunner, id: string, answer: string | null): Promise<HttpServerResponse.HttpServerResponse> {
  const tie = (await runner.ties.all()).find((candidate) => candidate.id === id);
  if (tie === undefined) return json({ error: 'That place is not connected any more', code: 'unknown_tie' }, 404);
  if (tie.provider !== 'google-chat') return json({ error: 'Only an answer in a Google Chat space can be sent again', code: 'not_google_chat' }, 409);
  const resolved = resolveTiedConversation(tie.conversation);
  if (resolved.kind !== 'ok' || !canAnswer(resolved.conversation)) {
    return json({ error: 'The conversation of this space is archived or gone. Connect another one.', code: 'conversation_unusable' }, 409);
  }
  const answers = await readTieAnswers(resolved.conversation.name);
  if (answer === null) return json({ answers } satisfies ChatTieAnswersResponse);
  const chosen = answers.find((row) => row.id === answer);
  if (chosen === undefined) return json({ error: 'That answer is not among the last ones of the conversation. List them again.', code: 'unknown_answer' }, 404);
  const result = await runner.resend(tie, chosen.text);
  if (result === 'posted') return json({ posted: true } satisfies ChatTieSentResponse);
  const { status, error } = NOT_SENT[result];
  return json({ error, code: result }, status);
}

const listRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/chat-ties',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const runner = currentChatTies();
    if (runner === null) return json({ ties: [] } satisfies ChatTiesResponse);
    return yield* Effect.promise(() =>
      rowsOf(runner).then((ties) => json({ ties } satisfies ChatTiesResponse), (error: unknown) => errorAnswer(error, `GET ${ROUTE}`)),
    );
  }),
);

const connectRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/chat-ties',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const runner = writable();
    if (HttpServerResponse.isHttpServerResponse(runner)) return runner;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    const provider = isRecord(body) && body['provider'] === 'google-chat' ? 'google-chat' : 'slack';
    return yield* Effect.promise(() => connectAnswer(runner, body).catch((error: unknown) => errorAnswer(error, `POST ${ROUTE}`, provider)));
  }),
);

const endRoute = HttpRouter.add(
  'DELETE',
  '/api/anywhere/chat-ties/:id',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const runner = writable();
    if (HttpServerResponse.isHttpServerResponse(runner)) return runner;
    const { id = '' } = yield* HttpRouter.params;
    return yield* Effect.promise(() => endAnswer(runner, id).catch((error: unknown) => errorAnswer(error, `DELETE ${ROUTE}/:id`)));
  }),
);

const answersRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/chat-ties/:id/answers',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const runner = writable();
    if (HttpServerResponse.isHttpServerResponse(runner)) return runner;
    const { id = '' } = yield* HttpRouter.params;
    return yield* Effect.promise(() => answersAnswer(runner, id, null).catch((error: unknown) => errorAnswer(error, `GET ${ROUTE}/:id/answers`)));
  }),
);

const sendAnswerRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/chat-ties/:id/answers',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const runner = writable();
    if (HttpServerResponse.isHttpServerResponse(runner)) return runner;
    const { id = '' } = yield* HttpRouter.params;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    const answer = isRecord(body) ? body['answer'] : null;
    if (typeof answer !== 'string' || answer === '') return json({ error: 'The body must be { "answer": the id of a listed answer }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() => answersAnswer(runner, id, answer).catch((error: unknown) => errorAnswer(error, `POST ${ROUTE}/:id/answers`)));
  }),
);

export const chatTiesRouteLayer = Layer.mergeAll(listRoute, connectRoute, endRoute, answersRoute, sendAnswerRoute);
