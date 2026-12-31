/**
 * Agents served over A2A (PAN-8206). `lib/fleet/serve-publish.ts` holds what is published and to whom.
 *
 * For the operator, from their own sign-in. These paths have no row in `route-scopes.ts`, so they need admin:
 *
 * - `GET /api/agent-directory/serving`: what is published, its callers, and what could be published.
 * - `POST /api/agent-directory/serving` `{ target, name?, description, skills?, reach?, origin?, confirmPublic? }`: publish one bot.
 * - `DELETE /api/agent-directory/serving/:id`: end the address, its credentials and the work behind them.
 *
 * - `POST /api/agent-directory/serving/:id/callers` `{ label, project? }`: let one caller ask it. Only this answer has the credential.
 * - `DELETE /api/agent-directory/serving/callers/:id`: end one credential and the work behind it.
 *
 * Each answers with the whole view, so the page never shows what was true before.
 *
 * For callers, outside `/api`:
 *
 * - `GET /a2a/:id/.well-known/agent-card.json`: the card. It needs no credential, as A2A clients read it first.
 * - `POST /a2a/:id`: one A2A request with a caller's credential (`lib/fleet/serve-receive.ts`).
 *
 * An agent that is not published, was unpublished, or does not reach as far as the request came from is the same 404.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { publishServe, reachesServed, ServeError, type ServeErrorCode, type ServePublishDeps, type ServedRequestFacts } from '../../../lib/fleet/serve-publish.js';
import { receiveServe, SERVED_BODY_MAX_BYTES, type ServeReceiveDeps } from '../../../lib/fleet/serve-receive.js';
import type { TagEditor } from '../../../lib/fleet/tags-catalog.js';
import { isPublicIngressOpen, publicMcpRelayHostname } from '../../../lib/mcp/public-mcp.js';
import { triggerDashboardPort, triggerFunnelBaseUrl } from '../../../lib/triggers/setup.js';

import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { publicIngressOf } from '../public-ingress.js';
import { createFixedWindowLimiter } from '../public-mcp-rate-limit.js';
import { isCrossSiteBrowserRequest } from '../remote-request-gate.js';
import { forgetAgentDirectory } from '../services/agent-directory.js';
import { buildTargetDirectory, type TargetDirectory } from '../services/agent-directory-targets.js';
import { directCallerIp, isTrustedLocalCaller, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { managedBotServedDoor } from './managed-bots.js';
import { getHeaderFromMap, getTrustedOrigins, type HeaderMap } from './origin-validation.js';
import { readCappedTriggerBody } from './trigger-hooks.js';

export interface AgentServingDeps extends ServePublishDeps, ServeReceiveDeps {
  editor: TargetDirectory['editor'];
  factsOf: (request: HttpServerRequest.HttpServerRequest) => ServedRequestFacts;
}

const STATUS: Readonly<Partial<Record<ServeErrorCode, number>>> = {
  'not-allowed': 403, 'unknown-bot': 404, 'not-published': 404, 'unknown-caller': 404,
  'not-a-bot': 409, 'other-computer': 409, archived: 409, 'already-published': 409, 'public-off': 409, 'too-many-callers': 409,
};

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => jsonResponse(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export const NOT_SERVED = { error: 'not found' } as const;

/** The addresses of this Overdeck on the internet that are switched on now. */
export function servedPublicOrigins(): string[] {
  const relay = isPublicIngressOpen('relay') ? publicMcpRelayHostname() : null;
  const funnel = isPublicIngressOpen('funnel') ? triggerFunnelBaseUrl(getTrustedOrigins()) : null;
  return [...(relay === null ? [] : [`https://${relay}`]), ...(funnel === null ? [] : [funnel])];
}

/** A request through the channel of a linked computer is not local and has no address, so it reaches nothing here. */
export function servedFactsOf(request: HttpServerRequest.HttpServerRequest): ServedRequestFacts {
  const channel = channelOfRequest(request) !== null;
  return {
    ingress: publicIngressOf(request),
    local: !channel && isTrustedLocalCaller(request),
    clientIp: channel ? 'unknown' : directCallerIp(request),
    host: getHeaderFromMap(request.headers as HeaderMap, 'host'),
  };
}

/** The publication this request is for, or null: every reason looks the same from outside. */
export function servedFor(deps: AgentServingDeps, request: HttpServerRequest.HttpServerRequest, id: string): ReturnType<typeof publishServe.live> {
  if (isCrossSiteBrowserRequest(request.headers as HeaderMap)) return null;
  const served = publishServe.live(id);
  return served !== null && reachesServed(served, deps.factsOf(request), deps.publicOrigins()) ? served : null;
}

export function makeAgentServingRouteLayer(deps: AgentServingDeps) {
  const path = '/api/agent-directory/serving';

  /** One change or read by the operator. `run` refuses a null operator itself. */
  function manage(method: 'GET' | 'POST' | 'DELETE', at: `/${string}`, run: (operator: TagEditor | null, body: Record<string, unknown>, id: string) => object | void) {
    return HttpRouter.add(method, at, httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = method === 'GET' ? rejectUnauthorizedDashboardRequest(request) : rejectUnsafeDashboardMutationRequest(request);
      if (authError) return HttpServerResponse.setHeader(authError, 'Cache-Control', 'no-store');
      const body = method === 'POST' ? yield* request.json.pipe(Effect.orElseSucceed(() => null)) : null;
      const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return yield* Effect.promise(async () => {
        try {
          const operator = await deps.editor(resolveRequestCredential(request));
          const extra = run(operator, fields, id) ?? {};
          return answer({ ...publishServe.view(operator, deps), ...extra });
        } catch (error) {
          if (error instanceof ServeError) return answer({ code: error.code, error: error.message }, STATUS[error.code] ?? 400);
          throw error;
        }
      });
    })));
  }

  return Layer.mergeAll(
    manage('GET', path, () => {}),
    manage('POST', path, (operator, { target, name, description, skills, reach, origin, confirmPublic }) =>
      ({ servedId: publishServe.publish(operator, { target, name, description, skills, reach, origin, confirmPublic }, deps) })),
    manage('DELETE', `${path}/:id`, (operator, _body, id) => publishServe.unpublish(operator, id, deps)),

    manage('POST', `${path}/:id/callers`, (operator, { label, project }, id) => {
      const { id: callerId, token } = publishServe.addCaller(operator, id, { label, project }, deps);
      return { callerId, token };
    }),
    manage('DELETE', `${path}/callers/:id`, (operator, _body, id) => publishServe.revokeCaller(operator, id, deps)),

    HttpRouter.add('POST', '/a2a/:id', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const servedId = (yield* HttpRouter.params)['id'] ?? '';
      if (servedFor(deps, request, servedId) === null) return answer(NOT_SERVED, 404);
      const header = (name: string) => getHeaderFromMap(request.headers as HeaderMap, name);
      const { status, body, retryAfterSeconds } = yield* Effect.promise(() => receiveServe({
        servedId, version: header('a2a-version'), token: /^Bearer +(\S+)$/i.exec(header('authorization') ?? '')?.[1] ?? null,
        read: () => Effect.runPromise(readCappedTriggerBody(request, SERVED_BODY_MAX_BYTES)),
      }, deps));
      return answer(body, status, {
        ...(retryAfterSeconds === undefined ? {} : { 'Retry-After': String(retryAfterSeconds) }),
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
      });
    }))),

    HttpRouter.add('GET', '/a2a/:id/.well-known/agent-card.json', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const served = servedFor(deps, request, (yield* HttpRouter.params)['id'] ?? '');
      return served === null ? answer(NOT_SERVED, 404) : answer(publishServe.card(served.id));
    }))),
  );
}

export function defaultAgentServingDeps(): AgentServingDeps {
  const [minute, hour] = [createFixedWindowLimiter(), createFixedWindowLimiter({ windowMs: 3_600_000 })];
  return {
    now: Date.now,
    loopbackOrigin: () => `http://127.0.0.1:${triggerDashboardPort()}`,
    publicOrigins: servedPublicOrigins,
    changed: forgetAgentDirectory,
    editor: buildTargetDirectory().editor,
    factsOf: servedFactsOf,
    door: managedBotServedDoor,
    perMinute: (key, limit) => minute.hit(key, limit).allowed,
    perHour: (key, limit) => hour.hit(key, limit).allowed,
  };
}

export const agentServingRouteLayer = makeAgentServingRouteLayer(defaultAgentServingDeps());
