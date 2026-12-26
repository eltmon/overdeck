/**
 * PAN-6264: the machine-wide notification pause.
 *
 * - `GET /api/notifications/pause` (`read:state`): the current
 *   `NotificationPauseStatus`.
 * - `POST /api/notifications/pause` (`operate`): `{ paused: false }` or
 *   `{ paused: true, until: <ISO time> | null }`; writes the row and returns
 *   the new status; 400 `{ error }` for an invalid body.
 *
 * The POST is guarded by `rejectUnsafeDashboardMutationRequest`, not
 * `validateOrigin`: header-borne credentials (the CLI's internal token, a
 * phone's channel credential, access tokens, connectors) pass, while a
 * browser session needs a trusted Origin and the dashboard CSRF header (D-12).
 *
 * Modeled on `routes/usage-limit-hold.ts`.
 */
import { parseNotificationPauseRequest } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { readNotificationPause, writeNotificationPause } from '../../../lib/notifications/pause.js';
import { jsonResponse } from '../http-helpers.js';
import { wakePageStatus } from '../services/page-status-wake.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const getPauseRoute = HttpRouter.add(
  'GET',
  '/api/notifications/pause',
  httpHandler(Effect.sync(() => jsonResponse(readNotificationPause()))),
);

const postPauseRoute = HttpRouter.add(
  'POST',
  '/api/notifications/pause',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // D-12: header credentials (CLI internal token, phone, tokens) pass; a browser needs a trusted Origin + CSRF header.
    const rejected = rejectUnsafeDashboardMutationRequest(request);
    if (rejected) return rejected;
    const text = yield* request.text;
    let body: unknown;
    try {
      body = JSON.parse(text || 'null');
    } catch {
      body = undefined;
    }
    const parsed = parseNotificationPauseRequest(body, Date.now());
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    const status = writeNotificationPause(parsed.request);
    wakePageStatus('notificationPause');
    console.log(`[notifications] ${status.paused ? `paused until ${status.until ?? 'resumed'}` : 'resumed'}`);
    return jsonResponse(status);
  })),
);

export const notificationsRouteLayer = Layer.mergeAll(getPauseRoute, postPauseRoute);
