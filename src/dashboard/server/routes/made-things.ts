/**
 * PAN-8320: `GET /api/things` (`read:conversations`), what was made in the simple view, as `MadeThings`.
 *
 * It also asks for the pictures that are missing (`services/thing-pictures.ts`), which the caller cannot steer.
 * No answer has a path in it. An isolated agent is refused by its fence, which closes reads by default.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { jsonResponse } from '../http-helpers.js';
import { readMadeThings } from '../services/made-things.js';
import { sitsHere } from './conversation-files.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export const madeThingsRouteLayer = HttpRouter.add('GET', '/api/things', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnauthorizedDashboardRequest(request);
  if (rejected) return rejected;
  const browser = yield* ServerBrowser;
  const body = yield* Effect.promise(() => readMadeThings(browser, { here: sitsHere(request) }));
  return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
})));
