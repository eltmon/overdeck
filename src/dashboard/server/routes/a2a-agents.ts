/**
 * PAN-8205: the external A2A agents that workers may be sent to.
 *
 *   GET    /api/settings/a2a-agents          every registered agent
 *   POST   /api/settings/a2a-agents          { cardUrl, gateway?, privateHost? } registers one
 *   DELETE /api/settings/a2a-agents?id=<id>  removes one
 *
 * For the operator: the paths have no row in `route-scopes.ts`, so they need
 * admin, as the custom gateways do. An agent's token can use a registered agent
 * and cannot add, change or remove one. No answer holds a key.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { listClientAgents, registerClient, type RegisterClientDeps, removeClientAgent } from '../../../lib/fleet/client-register.js';
import { A2aError } from '../../../lib/fleet/client-transport.js';
import { catalogTags } from '../../../lib/fleet/tags-catalog.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

export async function handleRegisterAgent(raw: unknown, deps?: RegisterClientDeps): Promise<Answer> {
  const { cardUrl, gateway, privateHost } = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (typeof cardUrl !== 'string' || (gateway != null && typeof gateway !== 'string') || (privateHost !== undefined && typeof privateHost !== 'boolean')) {
    return { status: 400, body: { error: 'cardUrl must be text, gateway the name of a custom gateway, and privateHost true or false' } };
  }
  try {
    const { agent, created } = await registerClient({ cardUrl, gateway: gateway ?? null, ...(privateHost === undefined ? {} : { privateHost }) }, deps);
    return { status: created ? 201 : 200, body: { agent, created } };
  } catch (error) {
    if (!(error instanceof A2aError)) throw error;
    return { status: error.code === 'endpoint-changed' ? 409 : 400, body: { error: error.message, code: error.code } };
  }
}

const listRoute = HttpRouter.add('GET', '/api/settings/a2a-agents', httpHandler(Effect.promise(async () => jsonResponse({ agents: await listClientAgents() }))));

const registerRoute = HttpRouter.add('POST', '/api/settings/a2a-agents', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refused = rejectUnsafeDashboardMutationRequest(request);
  if (refused) return refused;
  const text = yield* request.text;
  return yield* Effect.promise(async () => {
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch { /* answered as a missing cardUrl */ }
    const answer = await handleRegisterAgent(body, { describe: catalogTags.seedFromCard });
    return jsonResponse(answer.body, { status: answer.status });
  });
})));

const removeRoute = HttpRouter.add('DELETE', '/api/settings/a2a-agents', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refused = rejectUnsafeDashboardMutationRequest(request);
  if (refused) return refused;
  const id = new URL(request.url, 'http://localhost').searchParams.get('id') ?? '';
  const removed = yield* Effect.promise(() => removeClientAgent(id));
  return removed ? jsonResponse({ removed: true }) : jsonResponse({ error: 'That external agent is not registered.', code: 'unknown-agent' }, { status: 404 });
})));

export const a2aAgentsRouteLayer = Layer.mergeAll(listRoute, registerRoute, removeRoute);
