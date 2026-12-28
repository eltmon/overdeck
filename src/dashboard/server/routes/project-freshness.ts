/**
 * PAN-7680: how old what the dashboard knows about each registered project is.
 *
 * - `GET /api/registered-projects/freshness` (`read:state`): the `ProjectFreshnessBody` of
 *   `services/project-freshness.ts`. Pages learn of a change through `GET /api/page-status`. It asks GitHub nothing.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { servedPageAnswer } from '../services/page-status-wake.js';
import { readProjectFreshness } from '../services/project-freshness.js';
import { httpHandler } from './http-handler.js';

const readRoute = HttpRouter.add(
  'GET',
  '/api/registered-projects/freshness',
  httpHandler(Effect.gen(function* () {
    const at = Date.now();
    const body = yield* Effect.promise(() => readProjectFreshness(at));
    servedPageAnswer('projectFreshness', () => body, at);
    return jsonResponse(body);
  })),
);

export const projectFreshnessRouteLayer = Layer.mergeAll(readRoute);
