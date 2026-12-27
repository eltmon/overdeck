/**
 * PAN-7396: the state of the network, and what a low-data start held.
 *
 * - `GET /api/network/status` (`read:state`): `NetworkStatus`. Answered from memory.
 * - `POST /api/network/resume-held` (`operate`): release everything the start
 *   held; it then runs through its normal paths. 202, or 409 `nothing-held`.
 */
import type { NetworkStatus, ResumeHeldResult } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { serverHourReport, serverStartReport } from '../../../lib/github-quota/budget-link.js';
import { hostOutages } from '../../../lib/network/breaker.js';
import { dataModeState } from '../../../lib/network/data-mode.js';
import { heldStart, releaseStartHold } from '../../../lib/network/start-hold.js';
import { jsonResponse } from '../http-helpers.js';
import { gitHubReaderStatus } from '../services/github-state-service.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

export function networkStatus(): NetworkStatus {
  return { dataMode: dataModeState(), outages: hostOutages(), gitHub: gitHubReaderStatus(), held: heldStart(), gitHubStart: serverStartReport(), gitHubHour: serverHourReport() };
}

export function resumeHeld(): { status: 202; body: ResumeHeldResult } | { status: 409; body: { error: string; code: 'nothing-held' } } {
  const released = releaseStartHold();
  return released
    ? { status: 202, body: { resumed: true, items: released.items } }
    : { status: 409, body: { error: 'Nothing is held', code: 'nothing-held' } };
}

const statusRoute = HttpRouter.add(
  'GET',
  '/api/network/status',
  httpHandler(Effect.sync(() => jsonResponse(networkStatus()))),
);

const resumeHeldRoute = HttpRouter.add(
  'POST',
  '/api/network/resume-held',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const { status, body } = resumeHeld();
    return jsonResponse(body, { status });
  })),
);

export const networkRouteLayer = Layer.mergeAll(statusRoute, resumeHeldRoute);
