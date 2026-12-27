/**
 * PAN-5091: the terminal-backend restart recovery offer.
 *
 * - `GET /api/backend-restart-recovery` (`read:conversations`): the
 *   conversations the last backend restart left stopped, and the latest Resume
 *   all run.
 * - `POST /api/backend-restart-recovery/resume-all` (`operate`): resume them
 *   one at a time in the background; 202, or 409 while a run is in progress or
 *   when there is nothing to resume. An optional JSON body
 *   `{ "conversations"?: string[], "agents"?: string[] }` resumes only the
 *   offered items it names (PAN-5803); a malformed body is 400
 *   `invalid-selection`. `"idle"?: string[]` names idle conversations a
 *   shutdown stopped: they resume without the resume message, and never
 *   without being named (PAN-6884).
 * - `POST /api/backend-restart-recovery/later` (`operate`, PAN-7512): remember
 *   that a person answered for the interrupted sessions the body names (as for
 *   resume-all), or for all of them without a body; 200 `{ "answered": boolean }`,
 *   false when there is no offer. The offer stays.
 * - `POST /api/backend-restart-recovery/stop` (`operate`, PAN-5803): stop a
 *   running Resume all before its next resume and keep the offer; 200, or 409
 *   `not-running`.
 * - `POST /api/backend-restart-recovery/dismiss` (`operate`): drop the offer.
 *   A running Resume all stops before its next resume.
 *
 * Kept off `/api/conversations/:name` so no path segment reads as a name.
 * A changed offer wakes the Needs-you watch, so other browsers hear of it at once.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import {
  answerBackendRestartRecovery,
  dismissBackendRestartRecovery,
  getBackendRestartRecoverySnapshot,
  startBackendRestartResumeAll,
  stopBackendRestartResumeAll,
  type ResumeSelection,
} from '../services/backend-restart-recovery.js';
import { wakeNeedsYouWatch } from '../services/needs-you-state.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

const getRecoveryRoute = HttpRouter.add(
  'GET',
  '/api/backend-restart-recovery',
  httpHandler(Effect.promise(async () => jsonResponse(await getBackendRestartRecoverySnapshot()))),
);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** The selection in a resume-all body: undefined for an empty body, null when malformed. */
export function parseResumeSelection(text: string): ResumeSelection | undefined | null {
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { conversations, agents, idle } = parsed as Record<string, unknown>;
  if (conversations !== undefined && !isStringArray(conversations)) return null;
  if (agents !== undefined && !isStringArray(agents)) return null;
  if (idle !== undefined && !isStringArray(idle)) return null;
  return {
    ...(conversations !== undefined ? { conversations } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(idle !== undefined ? { idle } : {}),
  };
}

const invalidSelection = () => jsonResponse(
  { error: 'Selection must be { conversations?: string[], agents?: string[], idle?: string[] }', code: 'invalid-selection' },
  { status: 400 },
);

const resumeAllRoute = HttpRouter.add(
  'POST',
  '/api/backend-restart-recovery/resume-all',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const selection = parseResumeSelection(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    if (selection === null) return invalidSelection();
    const result = yield* Effect.promise(() => startBackendRestartResumeAll(selection));
    if (result.started) {
      wakeNeedsYouWatch('backendRestart');
      return jsonResponse(result, { status: 202 });
    }
    const error = result.reason === 'running'
      ? 'Resume all is already running'
      : 'No sessions are waiting to be resumed after a restart or shutdown';
    return jsonResponse({ error, code: result.reason }, { status: 409 });
  })),
);

const laterRoute = HttpRouter.add(
  'POST',
  '/api/backend-restart-recovery/later',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const selection = parseResumeSelection(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    if (selection === null) return invalidSelection();
    const answered = answerBackendRestartRecovery(selection);
    if (answered) wakeNeedsYouWatch('backendRestart');
    return jsonResponse({ answered });
  })),
);

const stopRoute = HttpRouter.add(
  'POST',
  '/api/backend-restart-recovery/stop',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    if (stopBackendRestartResumeAll()) return jsonResponse({ stopping: true });
    return jsonResponse({ error: 'No Resume all run is in progress', code: 'not-running' }, { status: 409 });
  })),
);

const dismissRoute = HttpRouter.add(
  'POST',
  '/api/backend-restart-recovery/dismiss',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    dismissBackendRestartRecovery();
    wakeNeedsYouWatch('backendRestart');
    return jsonResponse({ dismissed: true });
  })),
);

export const backendRestartRecoveryRouteLayer = Layer.mergeAll(getRecoveryRoute, resumeAllRoute, laterRoute, stopRoute, dismissRoute);
