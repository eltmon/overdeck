/**
 * `POST /api/self/chat-messages` `{ text?, files?, replyTo?, place? }` (PAN-8348): a conversation prepares a message for
 * its connected Slack channel or Google Chat space. It goes out at once (PAN-8465). When the owner wants to see messages
 * of Overdeck first, it waits in "To approve", and only they send it.
 *
 * Auth: the route-scope table asks for `tell`, and the handler for the token of a conversation: an agent has no
 * connected chat. The conversation comes from the token, never from the body. The browser never calls it.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { chatFileWhyText } from '@overdeck/contracts';

import { jsonResponse } from '../http-helpers.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import type { MessageToPrepare, PreparedMessages } from '../services/chat-prepared-messages.js';
import { currentChatTies } from '../services/chat-tie-runner.js';
import { ANSWER_POST_MAX_CHARS } from '../services/delegation-conversations.js';
import { type DashboardCredential, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import type { SelfRouteResult } from './self-jobs.js';

export interface SelfChatMessagesRouteDeps {
  caller?: SelfCallerDeps;
  /** Null while this machine has no connected chats. */
  preparedMessages?: () => Pick<PreparedMessages, 'prepare'> | null;
}

/** Ten can be kept. The others are named as left out, up to this many. */
const PATHS_MAX = 40;
const PATH_MAX_CHARS = 4_000;
const NAME_MAX_CHARS = 300;

const BAD_BODY = { error: `body must be { text, files, replyTo, place }, with a text or at most ${PATHS_MAX} paths, or both`, code: 'bad-body' } as const;
const TOO_LONG = { error: `The text is longer than ${ANSWER_POST_MAX_CHARS} characters. Shorten it, or send a part of it as a file.`, code: 'too-long' } as const;
const NOT_A_CONVERSATION = { error: 'only a conversation can prepare a message for a connected chat', code: 'not-a-conversation' } as const;
const NO_CHATS = { error: 'No chat is connected on this machine now.', code: 'no-connected-chats' } as const;
const NOTE = 'Your operator decides whether this message goes out. Do not write that it was sent. You do not hear what they decide.';
const SENT_NOTE = 'The message is posted. Do not send it again.';

const isName = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= NAME_MAX_CHARS;

/** A field that is null counts as one that is not there. */
function bodyOf(json: string): MessageToPrepare | null {
  let body: unknown;
  try {
    body = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { text, files, replyTo, place } = body as Record<string, unknown>;
  const said = text ?? null;
  const paths = files ?? [];
  if (!(said === null || typeof said === 'string') || !Array.isArray(paths) || paths.length > PATHS_MAX) return null;
  if (!paths.every((path) => typeof path === 'string' && path !== '' && path.length <= PATH_MAX_CHARS)) return null;
  if (paths.length === 0 && (said === null || said.trim() === '')) return null;
  const [reply, named] = [replyTo ?? null, place ?? null];
  return (reply === null || isName(reply)) && (named === null || isName(named)) ? { text: said, files: paths, replyTo: reply, place: named } : null;
}

export async function handleSelfChatMessage(credential: DashboardCredential | null, bodyText: string, deps: SelfChatMessagesRouteDeps = {}): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  if (resolved.caller.agentKind !== 'conversation') return { status: 403, body: NOT_A_CONVERSATION };
  const message = bodyOf(bodyText);
  if (message === null) return { status: 400, body: BAD_BODY };
  if (message.text !== null && message.text.length > ANSWER_POST_MAX_CHARS) return { status: 400, body: TOO_LONG };
  const preparedMessages = (deps.preparedMessages ?? (() => currentChatTies()?.preparedMessages ?? null))();
  if (preparedMessages === null) return { status: 409, body: NO_CHATS };
  const result = await preparedMessages.prepare(resolved.caller.agentId, message);
  if (!result.ok) return { status: result.status, body: { error: result.error, code: result.code } };
  const { place, service, thread, replaced, sent, kept, left, folders } = result;
  return {
    status: 200,
    body: { status: sent ? 'sent' : 'waits', place, service, thread, replaced, kept, refused: left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })), folders, note: sent ? SENT_NOTE : NOTE },
  };
}

export function makeSelfChatMessagesRouteLayer(deps: SelfChatMessagesRouteDeps = {}) {
  return HttpRouter.add(
    'POST',
    '/api/self/chat-messages',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const result = yield* Effect.promise(() => handleSelfChatMessage(resolveRequestCredential(request), bodyText, deps));
      return jsonResponse(result.body, { status: result.status });
    })),
  );
}

export const selfChatMessagesRouteLayer = makeSelfChatMessagesRouteLayer();
