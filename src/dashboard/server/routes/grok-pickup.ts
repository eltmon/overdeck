/** Only the operator can bind a Grok routine. Neither bots nor agent tokens can redirect notifications. */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { jsonResponse } from '../http-helpers.js';
import { grokPickup } from '../services/grok-pickup.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

function route(method: 'GET' | 'PUT' | 'DELETE' | 'POST') {
  return httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const denied = method === 'GET' ? rejectUnauthorizedDashboardRequest(request) : rejectUnsafeDashboardMutationRequest(request);
    if (denied) return denied;
    const credential = resolveRequestCredential(request);
    if (credential?.kind !== 'root-session' && credential?.kind !== 'internal-token') {
      return jsonResponse({ error: 'Only the dashboard owner can manage automatic pickup.' }, { status: 403 });
    }
    const id = (yield* HttpRouter.params)['id'] ?? '';
    let input: unknown;
    if (method === 'PUT') {
      const text = yield* request.text;
      try { input = JSON.parse(text); } catch { return jsonResponse({ error: 'Invalid routine details.' }, { status: 400 }); }
    }
    const result = yield* Effect.promise(() => grokPickup.settings(id, method, input).catch(() => ({
      status: 500, body: { error: 'Could not access the local routine settings.' },
    })));
    return HttpServerResponse.setHeader(jsonResponse(result.body, { status: result.status }), 'Cache-Control', 'no-store');
  }));
}

export const grokPickupRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/bot-tasks/grok-pickup/:id', route('GET')),
  HttpRouter.add('PUT', '/api/bot-tasks/grok-pickup/:id', route('PUT')),
  HttpRouter.add('POST', '/api/bot-tasks/grok-pickup/:id', route('POST')),
  HttpRouter.add('DELETE', '/api/bot-tasks/grok-pickup/:id', route('DELETE')),
  Layer.effectDiscard(Effect.gen(function* () {
    void grokPickup.resume().catch(() => console.warn('[bot-tasks] Could not resume Grok pickup.'));
    yield* Effect.addFinalizer(() => Effect.sync(() => grokPickup.stop()));
  })),
);
