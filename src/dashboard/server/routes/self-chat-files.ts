/**
 * `POST /api/self/chat-answer-files` `{ message, files }` (PAN-8250): a conversation names the files of its answer to
 * a message from a connected chat.
 *
 * Auth: the route-scope table asks for `tell`, and the handler for the token of a conversation: an agent has no
 * connected chat. The conversation comes from the token, never from the body. The browser never calls it.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { chatFileWhyText } from '@overdeck/contracts';

import { jsonResponse } from '../http-helpers.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import type { AnswerFiles } from '../services/chat-answer-files.js';
import { currentChatTies } from '../services/chat-tie-runner.js';
import { type DashboardCredential, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import type { SelfRouteResult } from './self-jobs.js';

export interface SelfChatFilesRouteDeps {
  caller?: SelfCallerDeps;
  /** Null while this machine has no connected chats. */
  answerFiles?: () => Pick<AnswerFiles, 'attach'> | null;
}

/** Ten can be kept. The others are named as left out, up to this many. */
const PATHS_MAX = 40;
const PATH_MAX_CHARS = 4_000;

const BAD_BODY = { error: `body must be { message, files }, with the id of the chat message and at most ${PATHS_MAX} paths`, code: 'bad-body' } as const;
const NOT_A_CONVERSATION = { error: 'only a conversation can answer a connected chat', code: 'not-a-conversation' } as const;
const NO_CHATS = { error: 'No chat is connected on this machine now.', code: 'no-connected-chats' } as const;
const NOTE = 'These files go out with your answer, unless your operator chose to look first. Do not write that they arrived.';

function bodyOf(text: string): { readonly message: string; readonly files: readonly string[] } | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { message, files } = body as Record<string, unknown>;
  if (typeof message !== 'string' || message === '' || !Array.isArray(files) || files.length > PATHS_MAX) return null;
  return files.every((file) => typeof file === 'string' && file !== '' && file.length <= PATH_MAX_CHARS) ? { message, files } : null;
}

export async function handleChatAnswerFiles(credential: DashboardCredential | null, bodyText: string, deps: SelfChatFilesRouteDeps = {}): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  if (resolved.caller.agentKind !== 'conversation') return { status: 403, body: NOT_A_CONVERSATION };
  const body = bodyOf(bodyText);
  if (body === null) return { status: 400, body: BAD_BODY };
  const answerFiles = (deps.answerFiles ?? (() => currentChatTies()?.answerFiles ?? null))();
  if (answerFiles === null) return { status: 409, body: NO_CHATS };
  const result = await answerFiles.attach(resolved.caller.agentId, body.message, body.files);
  if (!result.ok) return { status: result.status, body: { error: result.error, code: result.code } };
  const { set, folders } = result;
  return {
    status: 200,
    body: {
      kept: set.kept.map(({ name, size }) => ({ name, size })),
      refused: set.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })),
      folders,
      note: NOTE,
    },
  };
}

export function makeSelfChatFilesRouteLayer(deps: SelfChatFilesRouteDeps = {}) {
  return HttpRouter.add(
    'POST',
    '/api/self/chat-answer-files',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const result = yield* Effect.promise(() => handleChatAnswerFiles(resolveRequestCredential(request), bodyText, deps));
      return jsonResponse(result.body, { status: result.status });
    })),
  );
}

export const selfChatFilesRouteLayer = makeSelfChatFilesRouteLayer();
