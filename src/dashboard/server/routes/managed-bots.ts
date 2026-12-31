/**
 * PAN-8186: the managed bot routes (`services/managed-bots/identity-directory.ts` holds the rules).
 *
 * - `GET /api/managed-bots` (`read:state`): every bot, tagged `managed` or `connected`.
 * - `GET /api/managed-bots/find?bot=<id or name>[&kind=managed]` (`read:state`): the one bot, or 409
 *   `ambiguous-bot` with the candidates.
 * - `POST /api/managed-bots/preview` `{ bot }`: what a create would save. Writes nothing.
 * - `POST /api/managed-bots` `{ bot, operationId }`: save a bot. Starts no session.
 * - `PATCH /api/managed-bots/:id` `{ changes, revision, operationId }`
 * - `POST /api/managed-bots/:id/state` `{ action, revision, operationId }`: pause, resume, archive, restore.
 *
 * The four writes have no row in `route-scopes.ts`: root credentials only, and the service refuses
 * every other credential as well. Answers are `no-store`.
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { jsonResponse } from '../http-helpers.js';
import { directoryManagedBotIdentity, type ManagedBotAnswer, type ManagedBotDirectory } from '../services/managed-bots/identity-directory.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = (answer: ManagedBotAnswer) => noStore(jsonResponse(answer.body, { status: answer.status }));

/** The parsed body, or undefined when it is not JSON (the service answers 400). */
function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

const read = (run: (credential: DashboardCredential | null, query: URLSearchParams) => Promise<ManagedBotAnswer>) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnauthorizedDashboardRequest(request);
  if (authError) return noStore(authError);
  const url = HttpServerRequest.toURL(request);
  const query = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
  return answered(yield* Effect.promise(() => run(resolveRequestCredential(request), query)));
}));

const write = (run: (credential: DashboardCredential | null, id: string, body: unknown) => Promise<ManagedBotAnswer>) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnsafeDashboardMutationRequest(request);
  if (authError) return noStore(authError);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  const body = parseJson(yield* request.text);
  return answered(yield* Effect.promise(() => run(resolveRequestCredential(request), id, body)));
}));

export function makeManagedBotsRouteLayer(directory: ManagedBotDirectory) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots', read((credential) => directory.list(credential))),
    HttpRouter.add('GET', '/api/managed-bots/find', read((credential, query) => directory.find(credential, query.get('bot') ?? '', query.get('kind') === 'managed'))),
    HttpRouter.add('POST', '/api/managed-bots/preview', write((credential, _id, body) => directory.preview(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots', write((credential, _id, body) => directory.create(credential, body))),
    HttpRouter.add('PATCH', '/api/managed-bots/:id', write((credential, id, body) => directory.edit(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/state', write((credential, id, body) => directory.setState(credential, id, body))),
  );
}

export const managedBotsRouteLayer = makeManagedBotsRouteLayer(directoryManagedBotIdentity());
