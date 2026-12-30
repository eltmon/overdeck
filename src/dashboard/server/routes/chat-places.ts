/**
 * The routes of the notice "People to allow" (PAN-7895).
 *
 * - `GET /api/anywhere/chat-places`: the open notices, `{ places }`.
 * - `POST /api/anywhere/chat-places/done` with `{ provider, workspaceId, place }`: ends one, because the
 *   owner saw its people or chose **Not now**. It is no error when there is none.
 *
 * Root only, like the notices of new bots: the name of a place is text of other people.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { type ChatPlaceRef, endPlace } from '../../../lib/overdeck/chat-place-records.js';
import { jsonResponse } from '../http-helpers.js';
import { chatPlaceNotices } from '../services/chat-places.js';
import { wakeNeedsYouWatch } from '../services/needs-you-state.js';
import { noStore, rejectNonRoot } from './connectors.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const WHAT = 'read these notices';

function placeOf(text: string): ChatPlaceRef | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { provider, workspaceId, place } = value as Record<string, unknown>;
  if ((provider !== 'slack' && provider !== 'google-chat') || typeof workspaceId !== 'string' || typeof place !== 'string') return null;
  return { provider, installationId: workspaceId, place };
}

function refuse(request: HttpServerRequest.HttpServerRequest, mutation: boolean): HttpServerResponse.HttpServerResponse | null {
  const authError = mutation ? rejectUnsafeDashboardMutationRequest(request) : rejectUnauthorizedDashboardRequest(request);
  return authError ? noStore(authError) : rejectNonRoot(resolveRequestCredential(request)?.kind, WHAT);
}

const listRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/chat-places',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return refuse(request, false) ?? noStore(jsonResponse({ places: chatPlaceNotices() }));
  })),
);

const doneRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/chat-places/done',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const place = placeOf(yield* request.text);
    if (!place) return noStore(jsonResponse({ error: 'The body must be { "provider", "workspaceId", "place" }' }, { status: 400 }));
    if (endPlace(place, Date.now())) wakeNeedsYouWatch('chatPlaces');
    return noStore(jsonResponse({ ok: true }));
  })),
);

export const chatPlacesRouteLayer = Layer.mergeAll(listRoute, doneRoute);
