/**
 * PAN-7881: the routes of "To approve", the messages of other people that wait for the owner
 * (`services/approval-gate.ts` holds the rules).
 *
 * - `GET /api/to-approve`: what waits, and the last entries that ended.
 * - `POST /api/to-approve/:id/approve` and `/decline`: the decision on the revision the owner read.
 * - `POST /api/to-approve/notice-seen`: the one-time notice was read.
 *
 * All four take the scope `approve`, the GET too, and the service refuses every credential that is not
 * a person's own: an agent token that holds `approve`, the internal token, a linked machine, a
 * connector and a team member.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { approvalGate, type ApprovalGate, type GateResult } from '../services/approval-gate.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = (result: GateResult) => noStore(jsonResponse(result.body, { status: result.status }));

function jsonObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type Write = (credential: DashboardCredential | null, id: string, body: Record<string, unknown>) => GateResult | Promise<GateResult>;

const write = (run: Write) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnsafeDashboardMutationRequest(request);
  if (authError) return noStore(authError);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  const body = jsonObject(yield* request.text);
  return answered(yield* Effect.promise(async () => run(resolveRequestCredential(request), id, body)));
}));

export function makeToApproveRouteLayer(gate: Pick<ApprovalGate, 'list' | 'approve' | 'decline' | 'noticeSeen'>) {
  return Layer.mergeAll(
    HttpRouter.add(
      'GET',
      '/api/to-approve',
      httpHandler(Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authError = rejectUnauthorizedDashboardRequest(request);
        if (authError) return noStore(authError);
        return answered(yield* Effect.promise(() => gate.list(resolveRequestCredential(request))));
      })),
    ),
    HttpRouter.add('POST', '/api/to-approve/notice-seen', write((credential) => gate.noticeSeen(credential))),
    HttpRouter.add('POST', '/api/to-approve/:id/approve', write((credential, id, body) => gate.approve(credential, id, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/decline', write((credential, id, body) => gate.decline(credential, id, body))),
  );
}

export const toApproveRouteLayer = makeToApproveRouteLayer(approvalGate);
