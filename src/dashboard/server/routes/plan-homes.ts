/**
 * PAN-7324: plan homes whose planning files no longer reach their upstream.
 *
 * - `GET /api/plan-homes/drift` (`read:state`): what the last look found (`PlanHomeDriftSnapshot`). It looks at nothing itself.
 * - `POST /api/plan-homes/:project/repair` (`approve`): combine both sides and push, for a person only: a dashboard session,
 *   a paired device or a phone. Any other credential, the internal token included, gets 403 `person-only`, because agents hold
 *   those. 404 `unknown-project`; else 200 with a `PlanHomeRepairResult`, also when the repair was refused.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { planHomeDriftSnapshot, repairPlanHome } from '../services/plan-home-drift-service.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const driftRoute = HttpRouter.add(
  'GET',
  '/api/plan-homes/drift',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return rejectUnauthorizedDashboardRequest(request) ?? jsonResponse(planHomeDriftSnapshot());
  })),
);

const repairRoute = HttpRouter.add(
  'POST',
  '/api/plan-homes/:project/repair',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    if (!isPersonCredential(resolveRequestCredential(request))) {
      return jsonResponse({ error: 'person-only', message: 'Only a person repairs a plan home, in the dashboard.' }, { status: 403 });
    }
    const result = yield* Effect.promise(() => repairPlanHome(params['project'] ?? ''));
    return result ? jsonResponse(result) : jsonResponse({ error: 'unknown-project' }, { status: 404 });
  })),
);

export const planHomesRouteLayer = Layer.mergeAll(driftRoute, repairRoute);
