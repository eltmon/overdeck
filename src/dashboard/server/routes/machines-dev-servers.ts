/**
 * The machine door for dev servers (PAN-6047 WI-17, §5.2): what a linked machine asks this
 * machine (the owner) for.
 *
 *   GET  /api/machines/dev-servers?issue=&conversation=   → BrowserDevServerList  (read:state)
 *   POST /api/machines/dev-servers/stop  { pid, port }     → 204 or the local stop's answers (operate)
 *
 * Both take exactly a `machine` credential (403 `machine-only`). The list is this machine's own
 * (rows with `machine: null`); `?issue=` covers this machine's conversations with that issue and
 * its workspace directories, through attribution. The stop also needs an operator actor (the gate
 * fences agent actors from every non-read machine route) and an operator-level link (403
 * `machine-access-insufficient`).
 */
import { BrowserStopDevServerInput, type BrowserStopDevServerError, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import type { DevServers } from '../../../lib/browser/dev-servers/dev-servers.js';
import { DevServerStopError, stopDevServer } from '../../../lib/browser/dev-servers/stop-server.js';
import { jsonResponse } from '../http-helpers.js';
import { sharedDevServerList } from './browser-dev-servers.js';
import { guardedBody } from './browser.js';
import { resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { machineOnly } from './machines-work.js';

export interface MachinesDevServersDeps {
  readonly credential: (request: HttpServerRequest.HttpServerRequest) => DashboardCredential | null;
  readonly devServers: () => DevServers;
  readonly stop: (input: { readonly pid: number; readonly port: number }) => Promise<void>;
}

const defaultDeps: MachinesDevServersDeps = {
  credential: (request) => resolveRequestCredential(request),
  devServers: sharedDevServerList,
  stop: (input) => stopDevServer(input),
};

const json = (body: unknown, status = 200) => jsonResponse(body, { status });

const STOP_STATUS: Record<BrowserStopDevServerError, number> = {
  'not-found': 404,
  'shared-group': 409,
  unsupported: 501,
  'signal-failed': 502,
};

const decodeStopInput = Schema.decodeUnknownOption(BrowserStopDevServerInput);

export function makeMachinesDevServersRouteLayer(deps: MachinesDevServersDeps = defaultDeps) {
  const list = HttpRouter.add(
    'GET',
    '/api/machines/dev-servers',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (deps.credential(request)?.kind !== 'machine') return machineOnly();
        const query = new URL(request.url, 'http://localhost').searchParams;
        const issue = query.get('issue')?.trim();
        const conversation = query.get('conversation')?.trim();
        if ((issue ? 1 : 0) + (conversation ? 1 : 0) !== 1) {
          return json({ error: 'bad_request', message: 'Give exactly one of issue and conversation.' }, 400);
        }
        const owner: BrowserTabOwner = issue ? { kind: 'issue', issueId: issue.toUpperCase() } : { kind: 'conversation', name: conversation! };
        return yield* Effect.promise(async () => {
          try {
            // Rows of this machine only: never this machine's own linked machines.
            return json(await deps.devServers().list({ owner }, { localOnly: true }));
          } catch (error) {
            return json({ error: 'browser_operation_failed', message: error instanceof Error ? error.message : String(error) }, 500);
          }
        });
      }),
    ),
  );
  const stop = HttpRouter.add(
    'POST',
    '/api/machines/dev-servers/stop',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const credential = deps.credential(request);
        if (credential?.kind !== 'machine') return machineOnly();
        if (credential.access !== 'operator') {
          return json({ code: 'machine-access-insufficient', error: 'Stopping a dev server needs an operator-level link.' }, 403);
        }
        const { rejection, body } = yield* guardedBody;
        if (rejection) return rejection;
        const input = decodeStopInput(body);
        if (Option.isNone(input)) return json({ error: 'bad_request', message: 'The body must be { pid, port } with a positive pid.' }, 400);
        const { pid, port } = input.value;
        return yield* Effect.promise(async () => {
          try {
            await deps.stop({ pid, port });
            deps.devServers().invalidate();
            return HttpServerResponse.empty({ status: 204 });
          } catch (error) {
            if (error instanceof DevServerStopError) return json({ error: error.reason, message: error.message }, STOP_STATUS[error.reason]);
            return json({ error: 'signal-failed', message: error instanceof Error ? error.message : String(error) }, 502);
          }
        });
      }),
    ),
  );
  return Layer.mergeAll(list, stop);
}

export const machinesDevServersRouteLayer = makeMachinesDevServersRouteLayer();
