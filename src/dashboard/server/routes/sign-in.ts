/**
 * PAN-8317: the sign-in of Claude, ChatGPT or Google without a terminal window.
 *
 * - `GET` and `POST /api/sign-in/:program` (`claude`, `codex`, `agy`): for Help. Deliberately not in
 *   `ROUTE_SCOPES`, so only the operator.
 * - `GET` and `POST /api/conversations/:name/sign-in` (`operate`): the program is the one that the
 *   conversation waits for. Both agent fences refuse it, the GET too: the one-time code would let its reader
 *   sign Overdeck in to an account of their own.
 *
 * The body of a POST is `{ "do": "open" | "again" | "stop" | "window" }`, and every answer is a `SignInState`.
 * `window` adds `sessionName` and the one-time cookie that `/ws/terminal` wants, and needs `admin` at both
 * addresses, as `/api/prereqs/terminals/:id` does. 400 for another body, 404 for an unknown program or
 * conversation, 409 with `code` `not-waiting`, `not-installed` or `trial`, whose `error` is for the person.
 *
 * `{ "do": "code", "code": "…" }` hands the code from the page to the program that runs already (PAN-8447). Only a
 * person may send it, at both addresses: a browser session, a paired device or a paired phone. Every token, the
 * internal one too, and a linked machine get 403 `person-only`, because none of them shows that a person sent it. 400
 * `not-a-code` for a text that is no code, 409 `no-code-wanted` when no program waits for one. No answer and no log
 * repeats the code.
 */
import {
  isSignInProgram,
  SIGN_IN_ACTIONS,
  type SignInAction,
  type SignInProgram,
  type SignInState,
  type SignInWindowState,
} from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { readStartWait } from '../../../lib/overdeck/start-wait-registry.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { sharedSignIns, type SignInPlace, type SignInRefusal } from '../services/setup-sign-in.js';
import { isHeadlessAuthHost } from './codex-auth.js';
import {
  credentialScopes,
  isTrustedLocalCaller,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
  resolveRequestCredential,
} from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

type Answer = ReturnType<typeof jsonResponse>;
type Request = HttpServerRequest.HttpServerRequest;

const NO_STORE = { 'Cache-Control': 'no-store' };

interface Subject {
  readonly program: SignInProgram;
  /** Null: Help asks. */
  readonly conversation: string | null;
}

const answerState = (state: SignInState): Answer => jsonResponse(state, { headers: NO_STORE });
const refuse = (status: number, error: string, code?: string): Answer => jsonResponse({ error, ...(code ? { code } : {}) }, { status });
const refusal = (result: SignInRefusal): Answer =>
  result.refused === 'trial' ? refuse(409, result.words, 'trial') : refuse(409, 'This sign-in cannot start on this computer yet', 'not-installed');

const subjectOfProgram = (program: string): Subject | Answer =>
  isSignInProgram(program) ? { program, conversation: null } : refuse(404, 'Unknown sign-in');

function subjectOfConversation(name: string): Subject | Answer {
  const conv = getConversationByName(name);
  if (!conv) return refuse(404, 'Conversation not found');
  const action = readStartWait(conv)?.action;
  return action?.kind === 'sign-in' && isSignInProgram(action.terminal)
    ? { program: action.terminal, conversation: name }
    : refuse(409, 'The conversation does not wait for a sign-in', 'not-waiting');
}

const isSubject = (value: Subject | Answer): value is Subject => 'program' in value;

/** A page that this computer opens reaches only a person who sits at it. */
const placeOf = (request: Request): SignInPlace => ({ noScreen: isHeadlessAuthHost() || !isTrustedLocalCaller(request) });

/** The code goes into a terminal, so it has no space, new line, Ctrl or Escape. A whole callback address fits. */
const CODE = /^[\x21-\x7e]{1,2048}$/;

interface Wish {
  readonly action: SignInAction;
  /** What the body calls the code, unchecked. */
  readonly code: unknown;
}

function parseWish(text: string): Wish | null {
  try {
    const body = JSON.parse(text) as { do?: unknown; code?: unknown } | null;
    const action = SIGN_IN_ACTIONS.find((known) => known === body?.do);
    return action ? { action, code: body?.code } : null;
  } catch {
    return null;
  }
}

async function giveCode(request: Request, { program }: Subject, given: unknown): Promise<Answer> {
  if (!isPersonCredential(resolveRequestCredential(request))) return refuse(403, 'Only a person at the dashboard can send the code', 'person-only');
  const code = typeof given === 'string' ? given.trim() : '';
  if (!CODE.test(code)) return refuse(400, 'This is not a code', 'not-a-code');
  const result = await sharedSignIns().giveCode(program, placeOf(request), code);
  return 'refused' in result ? refuse(409, 'No sign-in waits for a code', 'no-code-wanted') : answerState(result);
}

async function showWindow(request: Request, { program }: Subject): Promise<Answer> {
  const credential = resolveRequestCredential(request);
  if (!credential || !credentialScopes(credential).includes('admin')) return refuse(403, 'Only the operator can open a terminal window');
  const place = placeOf(request);
  const opened = await sharedSignIns().showWindow(program, place);
  if ('refused' in opened) return refusal(opened);
  const body: SignInWindowState = { ...sharedSignIns().state(program, place), sessionName: opened.sessionName };
  return jsonResponse(body, { headers: { ...NO_STORE, 'Set-Cookie': opened.cookie } });
}

async function act(request: Request, subject: Subject, { action, code }: Wish): Promise<Answer> {
  const signIns = sharedSignIns();
  const { program, conversation } = subject;
  const place = placeOf(request);
  try {
    if (action === 'window') return await showWindow(request, subject);
    if (action === 'code') return await giveCode(request, subject, code);
    if (action === 'stop') {
      await signIns.stop(program);
      return answerState(signIns.state(program, place));
    }
    const result = await signIns[action](program, place, conversation);
    return 'refused' in result ? refusal(result) : answerState(result);
  } catch {
    // The reason can hold the command or a path, so nobody gets it.
    console.error(`[sign-in] ${action} failed for ${program}`);
    return refuse(500, 'The sign-in could not be started');
  }
}

const getState = (param: 'program' | 'name', subjectOf: (value: string) => Subject | Answer) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnauthorizedDashboardRequest(request);
  if (rejected) return rejected;
  const subject = subjectOf((yield* HttpRouter.params)[param] ?? '');
  return isSubject(subject) ? answerState(sharedSignIns().state(subject.program, placeOf(request))) : subject;
}));

const postAction = (param: 'program' | 'name', subjectOf: (value: string) => Subject | Answer) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnsafeDashboardMutationRequest(request);
  if (rejected) return rejected;
  const wish = parseWish(yield* request.text);
  if (!wish) return refuse(400, `do must be one of ${SIGN_IN_ACTIONS.join(', ')}`);
  const subject = subjectOf((yield* HttpRouter.params)[param] ?? '');
  return isSubject(subject) ? yield* Effect.promise(() => act(request, subject, wish)) : subject;
}));

export const signInRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/sign-in/:program', getState('program', subjectOfProgram)),
  HttpRouter.add('POST', '/api/sign-in/:program', postAction('program', subjectOfProgram)),
  HttpRouter.add('GET', '/api/conversations/:name/sign-in', getState('name', subjectOfConversation)),
  HttpRouter.add('POST', '/api/conversations/:name/sign-in', postAction('name', subjectOfConversation)),
);
