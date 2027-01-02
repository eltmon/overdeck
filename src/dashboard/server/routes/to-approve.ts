/**
 * PAN-7881: the routes of "To approve", the messages of other people that wait for the owner
 * (`services/approval-gate.ts` holds the rules).
 *
 * - `GET /api/to-approve`: what waits, and the last entries that ended.
 * - `GET /api/to-approve/:id/files/:n`: one file of a message that waits (PAN-7891). A picture may be shown; anything
 *   else is a download, whatever the service says of it, because somebody else sent it.
 * - `POST /api/to-approve/:id/approve` and `/decline`: the decision on the revision the owner read.
 * - `POST /api/to-approve/:id/automatic`: the messages of its writer go on by themselves after a countdown (PAN-8246).
 *   `/:id/hold` stops the countdown of this message only, and `/:id/answer-first` stores that box while it counts.
 * - `POST /api/to-approve/people`: changes, removes or pauses the people of `automatic`. The list is in the feed.
 *   `{ asker, mayStartWork }` lets a person ask for work in a connected chat place, or ends that (PAN-8477).
 * - `POST /api/to-approve/notice-seen`: the one-time notice was read.
 *
 * All of them take the scope `approve`, the GETs too, and the service refuses every credential that is not
 * a person's own: an agent token that holds `approve`, the internal token, a linked machine, a
 * connector and a team member.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { contentDisposition } from '../../../lib/http/download-headers.js';
import { toWellFormedText } from '../../../lib/well-formed-text.js';
import { jsonResponse } from '../http-helpers.js';
import { approvalGate, type ApprovalGate, type GateFile, type GateResult } from '../services/approval-gate.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = (result: GateResult) => noStore(jsonResponse(result.body, { status: result.status }));

const PICTURES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function fileResponse({ file: { name, type, bytes } }: GateFile): HttpServerResponse.HttpServerResponse {
  const isPicture = PICTURES.has(type);
  return HttpServerResponse.uint8Array(new Uint8Array(bytes), {
    contentType: isPicture ? type : 'application/octet-stream',
    headers: {
      'Cache-Control': 'no-store',
      'Content-Disposition': contentDisposition(isPicture ? 'inline' : 'attachment', toWellFormedText(name)),
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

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

export function makeToApproveRouteLayer(gate: Pick<ApprovalGate, 'list' | 'file' | 'approve' | 'decline' | 'switchOn' | 'hold' | 'setAnswerFirst' | 'changePeople' | 'noticeSeen'>) {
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
    HttpRouter.add(
      'GET',
      '/api/to-approve/:id/files/:n',
      httpHandler(Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authError = rejectUnauthorizedDashboardRequest(request);
        if (authError) return noStore(authError);
        const { id = '', n = '' } = yield* HttpRouter.params;
        const result = yield* Effect.promise(() => gate.file(resolveRequestCredential(request), id, /^\d{1,3}$/.test(n) ? Number(n) : 0));
        return 'file' in result ? fileResponse(result) : answered(result);
      })),
    ),
    HttpRouter.add('POST', '/api/to-approve/notice-seen', write((credential) => gate.noticeSeen(credential))),
    HttpRouter.add('POST', '/api/to-approve/people', write((credential, _id, body) => gate.changePeople(credential, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/automatic', write((credential, id, body) => gate.switchOn(credential, id, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/hold', write((credential, id, body) => gate.hold(credential, id, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/answer-first', write((credential, id, body) => gate.setAnswerFirst(credential, id, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/approve', write((credential, id, body) => gate.approve(credential, id, body))),
    HttpRouter.add('POST', '/api/to-approve/:id/decline', write((credential, id, body) => gate.decline(credential, id, body))),
  );
}

export const toApproveRouteLayer = makeToApproveRouteLayer(approvalGate);
