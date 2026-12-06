/**
 * Agent isolation settings routes (PAN-6196) — Effect HttpRouter.Layer.
 *
 * Thin wrapper over src/lib/agent-isolation/settings.ts, modeled on
 * routes/computer-use.ts. Both routes are admin-only, with explicit
 * route-scopes.ts rows (PAN-6196: agents.isolation is the operator's switch,
 * never an agent's) so a scoped agent token is refused before the handler runs.
 *
 *   GET /api/agent-isolation/settings — AgentIsolationSettingsView
 *   PUT /api/agent-isolation/settings — body: a patch of enabled / allow_docker / allow_write
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import {
  AgentIsolationConfigError,
  AgentIsolationSettingsValidationError,
  readAgentIsolationSettings,
  saveAgentIsolationSettings,
} from '../../../lib/agent-isolation/settings.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as unknown) : {};
  } catch {
    return {};
  }
});

/** The settings view, or 422 when config.yaml has a syntax error or a malformed block. */
async function settingsResponse() {
  try {
    return jsonResponse(await readAgentIsolationSettings());
  } catch (err) {
    if (err instanceof AgentIsolationConfigError) return jsonResponse({ error: err.message }, { status: 422 });
    throw err;
  }
}

const getSettingsRoute = HttpRouter.add(
  'GET',
  '/api/agent-isolation/settings',
  httpHandler(Effect.promise(() => settingsResponse())),
);

const putSettingsRoute = HttpRouter.add(
  'PUT',
  '/api/agent-isolation/settings',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;

    return yield* Effect.promise(async () => {
      try {
        const view = await saveAgentIsolationSettings(body);
        return jsonResponse(view);
      } catch (err) {
        if (err instanceof AgentIsolationSettingsValidationError) return jsonResponse({ error: err.message }, { status: 400 });
        if (err instanceof AgentIsolationConfigError) return jsonResponse({ error: err.message }, { status: 422 });
        throw err;
      }
    });
  })),
);

export const agentIsolationRouteLayer = Layer.mergeAll(getSettingsRoute, putSettingsRoute);
