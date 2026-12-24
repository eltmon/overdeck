/**
 * `GET /api/epics/:key` (PAN-7137): an epic's tickets, each with its state, its
 * own pull requests, and the found ones that name it. Any ticket key is an
 * epic here. Read-only, and it never waits for the search of the forges.
 *
 * An isolated agent credential is refused (403) whether or not isolation is
 * switched on, before the key is read, as in `tickets.ts`: the answer spans
 * every registered project. `?refresh=1` skips the reader's holds.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { jsonResponse } from '../http-helpers.js';
import { readEpic } from '../services/epic-read.js';
import { resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface EpicsRouteDeps {
  credential: (request: HttpServerRequest.HttpServerRequest) => DashboardCredential | null;
  readEpic: typeof readEpic;
}

const defaultDeps: EpicsRouteDeps = { credential: resolveRequestCredential, readEpic };

export function createEpicsRouteLayer(deps: EpicsRouteDeps = defaultDeps) {
  return HttpRouter.add(
    'GET',
    '/api/epics/:key',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const key = (yield* HttpRouter.params)['key'] ?? '';
        const credential = deps.credential(request);
        if (credential && isIsolatedAgentCredential(credential)) {
          return jsonResponse({ error: 'an isolated agent cannot read an epic' }, { status: 403 });
        }
        const refresh = new URL(request.url, 'http://local').searchParams.get('refresh') === '1';
        const result = yield* Effect.promise(() => deps.readEpic(key, { refresh }));
        return result.ok ? jsonResponse(result.epic) : jsonResponse(result.body, { status: result.status });
      }),
    ),
  );
}

export const epicsRouteLayer = createEpicsRouteLayer();
