/**
 * PAN-5856: the sessions stopped at Claude Code's usage-limit menu.
 *
 * - `GET /api/usage-limit-hold` (`read:conversations`): the hold set (agents
 *   and conversations at the menu, with their reset time and resume mode) and
 *   the latest resume run.
 * - `POST /api/usage-limit-hold/resume-all` (`operate`): resume every held
 *   session one at a time in the background (answer "Stop and wait for limit
 *   to reset", then send the continue message); 202 `{ started, count }`, or
 *   409 while a run is in progress or when nothing is held.
 * - `POST /api/usage-limit-hold/stop` (`operate`): stop a running resume run
 *   before its next entry; 200, or 409 `not-running`.
 * - `POST /api/usage-limit-hold/:id/auto-continue` (`operate`, PAN-6057): body
 *   `{ enabled: boolean }` turns one entry's auto-continue off or back on;
 *   200 `{ ok: true }`, 400 bad body, 404 unknown id.
 * - `POST /api/usage-limit-hold/:id/resume` (`operate`, PAN-6057): resume one
 *   entry now; 202 `{ started, count }`, 404 unknown id, 409 while a run is in
 *   progress or when the entry cannot be resumed.
 *
 * Modeled on `routes/backend-restart-recovery.ts` (PAN-5091).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import {
  getUsageLimitHoldSnapshot,
  resumeHoldEntryNow,
  setHoldAutoContinue,
  startUsageLimitResumeAll,
  stopUsageLimitResumeAll,
} from '../services/usage-limit-hold.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

const getHoldRoute = HttpRouter.add(
  'GET',
  '/api/usage-limit-hold',
  httpHandler(Effect.sync(() => jsonResponse(getUsageLimitHoldSnapshot()))),
);

const resumeAllRoute = HttpRouter.add(
  'POST',
  '/api/usage-limit-hold/resume-all',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const result = startUsageLimitResumeAll('operator');
    if (result.started) return jsonResponse(result, { status: 202 });
    const error = result.reason === 'running'
      ? 'Resume all is already running'
      : 'No sessions are stopped on a usage limit';
    return jsonResponse({ error, code: result.reason }, { status: 409 });
  })),
);

const stopRoute = HttpRouter.add(
  'POST',
  '/api/usage-limit-hold/stop',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    if (stopUsageLimitResumeAll()) return jsonResponse({ stopping: true });
    return jsonResponse({ error: 'No resume run is in progress', code: 'not-running' }, { status: 409 });
  })),
);

const autoContinueRoute = HttpRouter.add(
  'POST',
  '/api/usage-limit-hold/:id/auto-continue',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const text = yield* request.text;
    let enabled: unknown;
    try {
      enabled = (JSON.parse(text || 'null') as { enabled?: unknown } | null)?.enabled;
    } catch {
      enabled = undefined;
    }
    if (typeof enabled !== 'boolean') return jsonResponse({ error: 'Body must be { "enabled": true | false }' }, { status: 400 });
    if (!setHoldAutoContinue(id, enabled)) return jsonResponse({ error: 'No held session with that id', code: 'unknown' }, { status: 404 });
    return jsonResponse({ ok: true });
  })),
);

const resumeOneRoute = HttpRouter.add(
  'POST',
  '/api/usage-limit-hold/:id/resume',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const result = resumeHoldEntryNow(id);
    if (result.started) return jsonResponse(result, { status: 202 });
    if (result.reason === 'unknown') return jsonResponse({ error: 'No held session with that id', code: 'unknown' }, { status: 404 });
    const error = result.reason === 'running' ? 'A resume run is already in progress' : 'This session cannot be resumed now';
    return jsonResponse({ error, code: result.reason }, { status: 409 });
  })),
);

export const usageLimitHoldRouteLayer = Layer.mergeAll(getHoldRoute, resumeAllRoute, stopRoute, autoContinueRoute, resumeOneRoute);
