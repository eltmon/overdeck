/**
 * PAN-7680: how old what the dashboard knows about each registered project is.
 *
 * - `GET /api/registered-projects/freshness` (`read:state`): the `ProjectFreshnessBody` of
 *   `services/project-freshness.ts`. Pages learn of a change through `GET /api/page-status`. It asks GitHub nothing.
 * - `POST /api/registered-projects/refresh` (`approve`), body `{ key }`: checks one project now and answers
 *   `{ project, refreshed }` after at most 45 seconds. Only a person may ask (`refuseUnlessPerson`); 404 for a key that is not registered.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { servedPageAnswer } from '../services/page-status-wake.js';
import { readProjectFreshness } from '../services/project-freshness.js';
import { refreshProject } from '../services/project-refresh.js';
import { httpHandler } from './http-handler.js';
import { parseObject, refuseUnlessPerson } from './project-personal.js';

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

const refreshRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/refresh',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const { key } = parseObject(yield* request.text);
    if (typeof key !== 'string') return jsonResponse({ error: 'key must be a project key' }, { status: 400 });
    const answer = yield* Effect.promise(() => refreshProject(key));
    return answer ? jsonResponse(answer) : jsonResponse({ error: 'Project not found' }, { status: 404 });
  })),
);

export const projectFreshnessRouteLayer = Layer.mergeAll(readRoute, refreshRoute);
