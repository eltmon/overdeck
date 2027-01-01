/**
 * PAN-8315: whether Home is simple or shows everything.
 *
 * - `GET /api/home-view` (`read:state`): the current `HomeViewState`.
 * - `PUT /api/home-view` (`operate`): `{ "view": "simple" | "everything" }` stores the choice for the
 *   whole Overdeck and returns the new state; 400 `{ error }` for another body.
 *
 * The PUT is guarded as the one of `routes/notifications.ts`: header-borne credentials pass, a browser
 * session needs a trusted Origin and the CSRF header. Agents that are isolated or on a linked machine
 * are refused by their fences.
 */
import { isHomeView } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { readHomeViewState, writeHomeViewChoice } from '../../../lib/overdeck/home-view.js';
import { jsonResponse } from '../http-helpers.js';
import { wakePageStatus } from '../services/page-status-wake.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const getHomeViewRoute = HttpRouter.add(
  'GET',
  '/api/home-view',
  httpHandler(Effect.promise(readHomeViewState).pipe(Effect.map((state) => jsonResponse(state)))),
);

const putHomeViewRoute = HttpRouter.add(
  'PUT',
  '/api/home-view',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectUnsafeDashboardMutationRequest(request);
    if (rejected) return rejected;
    const text = yield* request.text;
    let view: unknown;
    try {
      view = (JSON.parse(text) as { view?: unknown } | null)?.view;
    } catch {
      view = undefined;
    }
    if (!isHomeView(view)) return jsonResponse({ error: 'view must be "simple" or "everything"' }, { status: 400 });
    const chosen = view;
    const state = yield* Effect.promise(() => writeHomeViewChoice(chosen));
    wakePageStatus('homeView');
    return jsonResponse(state);
  })),
);

export const homeViewRouteLayer = Layer.mergeAll(getHomeViewRoute, putHomeViewRoute);
