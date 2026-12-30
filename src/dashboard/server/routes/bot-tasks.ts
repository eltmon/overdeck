/**
 * PAN-6363: the bot task routes (`services/bot-tasks.ts` holds the rules).
 *
 * - `POST /api/bot-tasks` (`tell`): send a task to a connected bot. An agent
 *   token sends for its own agent or conversation; a root credential sends as
 *   the operator, or as the conversation or agent named in `from`. Every other
 *   credential gets 403 `sender-not-allowed`. An isolated agent token never
 *   reaches the handler: the isolated-agent fence refuses it, because a bot
 *   task is an outbound data channel.
 * - `GET /api/bot-tasks` (`read:state`): tasks newest first, at most 200,
 *   with optional `?bot=<clientId>` and `?status=<status>`. Root sees every
 *   task, an agent token only the tasks it sent.
 * - `GET /api/bot-tasks/:id` (`read:state`): one task under the same rule;
 *   a task the caller may not see answers 404 `unknown-task`.
 * - `GET /api/bot-tasks/inbox` (`read:state`), `POST /api/bot-tasks/:id/claim`
 *   and `POST /api/bot-tasks/:id/report` (`tell`): the bot side. Only a bot
 *   caller (an OAuth token, identified by its client id) may use them; any
 *   other credential gets 403 `not-a-bot`, and another bot's task answers 404
 *   `unknown-task`. The inbox route is registered before `/:id`.
 *
 * Each handler checks the request with the dashboard auth helpers, resolves
 * the credential, and hands both to the service. Answers are `no-store`.
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { jsonResponse } from '../http-helpers.js';
import { type BotTaskResult, type BotTaskService, defaultBotTaskService } from '../services/bot-tasks.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { grokPickupRouteLayer } from './grok-pickup.js';
import { httpHandler } from './http-handler.js';

function noStore(response: HttpServerResponse.HttpServerResponse): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
}

function answer(result: BotTaskResult): HttpServerResponse.HttpServerResponse {
  return noStore(jsonResponse(result.body, { status: result.status }));
}

/** The parsed JSON body, or undefined when it is not JSON (the service answers 400 `bad-body`). */
function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return undefined;
  }
}

export function makeBotTasksRouteLayer(service: BotTaskService) {
  const sendRoute = HttpRouter.add(
    'POST',
    '/api/bot-tasks',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return noStore(authError);
      const body = parseJson(yield* request.text);
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.send(credential, body)));
    })),
  );

  const listRoute = HttpRouter.add(
    'GET',
    '/api/bot-tasks',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const url = HttpServerRequest.toURL(request);
      const params = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.list(credential, { bot: params.get('bot'), status: params.get('status') })));
    })),
  );

  const getRoute = HttpRouter.add(
    'GET',
    '/api/bot-tasks/:id',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.get(credential, id)));
    })),
  );

  const inboxRoute = HttpRouter.add(
    'GET',
    '/api/bot-tasks/inbox',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.inbox(credential)));
    })),
  );

  const claimRoute = HttpRouter.add(
    'POST',
    '/api/bot-tasks/:id/claim',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return noStore(authError);
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.claim(credential, id)));
    })),
  );

  const reportRoute = HttpRouter.add(
    'POST',
    '/api/bot-tasks/:id/report',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return noStore(authError);
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const body = parseJson(yield* request.text);
      const credential = resolveRequestCredential(request);
      return answer(yield* Effect.promise(() => service.report(credential, id, body)));
    })),
  );

  return Layer.mergeAll(sendRoute, listRoute, inboxRoute, getRoute, claimRoute, reportRoute);
}

export const botTasksRouteLayer = Layer.mergeAll(makeBotTasksRouteLayer(defaultBotTaskService()), grokPickupRouteLayer);
