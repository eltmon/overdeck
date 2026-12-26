/**
 * `GET /api/epics/:key` (PAN-7137): an epic's tickets, each with its state, its
 * own pull requests, and the found ones that name it. Any ticket key is an
 * epic here. It never waits for the search of the forges.
 * `GET /api/epics` (PAN-7138): the epics the operator keeps, from memory.
 * The writes under `/api/epics/:key/` (PAN-7138) store what the operator says
 * about an epic (`epic-item-commands.ts`).
 *
 * An isolated agent credential is refused (403) whether or not isolation is
 * switched on, before the key is read, as in `tickets.ts`: the answer spans
 * every registered project. `?refresh=1` skips the reader's holds.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { jsonResponse } from '../http-helpers.js';
import { createEpicItemCommands, type EpicCommandResult, type EpicItemCommands } from '../services/epic-item-commands.js';
import { epicReader } from '../services/epic-read.js';
import { resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

export interface EpicsRouteDeps {
  credential: (request: HttpServerRequest.HttpServerRequest) => DashboardCredential | null;
  readEpic: typeof epicReader.read;
  listEpics: typeof epicReader.list;
  validateOrigin: typeof validateOrigin;
  commands: EpicItemCommands;
}

/** The body as an object; null for anything else. No body at all is an empty object. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const defaultDeps: EpicsRouteDeps = {
  credential: resolveRequestCredential, readEpic: epicReader.read, listEpics: epicReader.list, validateOrigin, commands: createEpicItemCommands(),
};

export function createEpicsRouteLayer(deps: EpicsRouteDeps = defaultDeps) {
  const isIsolated = (request: HttpServerRequest.HttpServerRequest) => {
    const credential = deps.credential(request);
    return credential !== null && isIsolatedAgentCredential(credential);
  };
  const readRefusal = (request: HttpServerRequest.HttpServerRequest) =>
    (isIsolated(request) ? jsonResponse({ error: 'an isolated agent cannot read an epic' }, { status: 403 }) : null);

  /** A write: the origin, then the credential, then the body, then the command. */
  const write = (run: (params: Record<string, string | undefined>, body: Record<string, unknown>) => Promise<EpicCommandResult>) => httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const origin = deps.validateOrigin(request);
      if (!origin.ok) return jsonResponse({ error: origin.error }, { status: 403 });
      if (isIsolated(request)) return jsonResponse({ error: 'an isolated agent cannot change an epic' }, { status: 403 });
      const params = yield* HttpRouter.params;
      const body = jsonObject(yield* request.text);
      if (!body) return jsonResponse({ error: 'The body must be a JSON object', code: 'invalid-body' }, { status: 400 });
      const result = yield* Effect.promise(() => run(params, body));
      return jsonResponse(result.body, { status: result.status });
    }),
  );

  const listRoute = HttpRouter.add(
    'GET',
    '/api/epics',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return readRefusal(request) ?? jsonResponse(deps.listEpics());
      }),
    ),
  );

  const readRoute = HttpRouter.add(
    'GET',
    '/api/epics/:key',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const key = (yield* HttpRouter.params)['key'] ?? '';
        const refused = readRefusal(request);
        if (refused) return refused;
        const refresh = new URL(request.url, 'http://local').searchParams.get('refresh') === '1';
        const result = yield* Effect.promise(() => deps.readEpic(key, { refresh }));
        return result.ok ? jsonResponse(result.epic) : jsonResponse(result.body, { status: result.status });
      }),
    ),
  );

  const addRoute = HttpRouter.add('POST', '/api/epics/:key/items', write(({ key = '' }, body) => deps.commands.add(key, body)));
  const deployedRoute = HttpRouter.add('POST', '/api/epics/:key/items/:id/deployed', write(({ key = '', id = '' }, body) => deps.commands.confirmDeployed(key, id, body)));
  const removeRoute = HttpRouter.add('DELETE', '/api/epics/:key/items/:id', write(({ key = '', id = '' }) => deps.commands.remove(key, id)));
  const answersRoute = HttpRouter.add('POST', '/api/epics/:key/answers', write(({ key = '' }, body) => deps.commands.answer(key, body)));

  return Layer.mergeAll(listRoute, readRoute, addRoute, deployedRoute, removeRoute, answersRoute);
}

export const epicsRouteLayer = createEpicsRouteLayer();
