/**
 * The trial of the first day (PAN-8467).
 *
 * - `GET /api/trial` → `TrialState`. Inside the trial it says so, with the page that started it.
 * - `POST /api/trial/start`: starts a trial, or goes on with the one that is there, and answers when it is ready.
 * - `POST /api/trial/end`: ends it. Inside the trial it asks the Overdeck that started it.
 * - `POST /api/trial/keep`, `POST /api/trial/delete`: the two answers after its end.
 *
 * All of them are for the person at this computer: an agent, a phone, a linked machine and a page of another
 * computer are refused, also to read, because the answer names what was made.
 */
import type { TrialState } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { isLoopbackHost } from '../../../lib/anywhere/routes.js';
import { isTrialProcess } from '../../../lib/trial/identity.js';
import { jsonResponse } from '../http-helpers.js';
import { askForTrialEnd } from '../services/trial-self.js';
import { trialService, type TrialService } from '../services/trial-service.js';
import {
  isTrustedLocalCaller,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
  resolveRequestCredential,
} from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

function refusal(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null {
  const refused = request.method === 'GET' ? rejectUnauthorizedDashboardRequest(request) : rejectUnsafeDashboardMutationRequest(request);
  if (refused) return refused;
  const kind = resolveRequestCredential(request)?.kind;
  if ((kind === 'root-session' || kind === 'internal-token') && isTrustedLocalCaller(request)) return null;
  return jsonResponse({ error: 'A trial opens only on the computer that runs Overdeck.' }, { status: 403, headers: NO_STORE });
}

/** The page that asked, when its address is one of this computer. The trial leads back to it. */
function pageOf(request: HttpServerRequest.HttpServerRequest): string {
  const origin = request.headers['origin'];
  const url = origin ? URL.parse(origin) : null;
  return url && isLoopbackHost(url.hostname) ? url.origin : `http://127.0.0.1:${process.env.API_PORT ?? 3011}`;
}

const inside = (): TrialState => ({ kind: 'inside', parentUrl: process.env.OVERDECK_TRIAL_PARENT ?? '' });

const answer = (change: (request: HttpServerRequest.HttpServerRequest) => Promise<TrialState>) =>
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refusal(request);
    if (refused) return refused;
    return yield* Effect.promise(() => change(request).then(
      (state) => jsonResponse(state, { headers: NO_STORE }),
      (error: unknown) => jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 409, headers: NO_STORE }),
    ));
  }));

/** A change of the trial that only the Overdeck outside it makes. */
const outside = (change: (trial: TrialService, request: HttpServerRequest.HttpServerRequest) => Promise<TrialState>) =>
  answer(async (request) => (isTrialProcess() ? inside() : change(trialService(), request)));

export const trialRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/trial', outside((trial) => trial.state())),
  HttpRouter.add('POST', '/api/trial/start', outside((trial, request) => trial.start(pageOf(request)))),
  HttpRouter.add('POST', '/api/trial/keep', outside((trial) => trial.keep())),
  HttpRouter.add('POST', '/api/trial/delete', outside((trial) => trial.delete())),
  HttpRouter.add('POST', '/api/trial/end', answer(async () => {
    if (!isTrialProcess()) return trialService().end();
    if (!askForTrialEnd()) throw new Error('The Overdeck that started this trial has stopped.');
    return inside();
  })),
);
