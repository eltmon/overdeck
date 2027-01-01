/**
 * Restart-gate routes (PAN-3729) — the pinned wire contract for voluntary
 * dashboard restarts.
 *
 *   POST /api/restart-gate/requests  upsert + poll + TTL refresh (every 5s)
 *   POST /api/restart-gate/claim     take the exclusive right to restart
 *                                    granted: false while the restart hold is active (PAN-5057)
 *   POST /api/restart-gate/withdraw  leave the gate while outside an epoch (PAN-4888)
 *   POST /api/restart-gate/approve   operator approval (banner, `pan restart approve`);
 *                                    409 while the operator restart hold is active (PAN-5007)
 *   GET  /api/restart-gate           read door for the current gate
 *   POST /api/system/restart-notice  tell open pages that a planned restart stops the server (PAN-8411)
 *
 * These handlers are deliberately thin: every state transition happens inside
 * `services/restart-gate.ts`, the one writer for gate state. Nothing here
 * touches the gate file.
 *
 * A requester that gets 404 from these paths is talking to a server built
 * before this feature and proceeds ungated — that compat rule is what lets the
 * gate itself be deployed through an ungated restart.
 */

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import type { RestartGateKind } from '@overdeck/contracts';

import { describeRestartHold, readRestartHold } from '../../../lib/restart-hold.js';
import { getEventStore } from '../event-store.js';
import { jsonResponse } from '../http-helpers.js';
import { getRestartGate } from '../services/restart-gate.js';
import { httpHandler } from './http-handler.js';

const VALID_KINDS: readonly RestartGateKind[] = ['deploy', 'reload', 'restart'];

/** PAN-8411: how long the notice route waits so that the event frames leave before the SIGTERM that follows. */
const RESTART_NOTICE_FLUSH_MS = 100;

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  } catch {
    return {} as Record<string, unknown>;
  }
});

const postRequestRoute = HttpRouter.add(
  'POST',
  '/api/restart-gate/requests',
  httpHandler(
    Effect.gen(function* () {
      const body = yield* readJsonBody;
      const requesterId = typeof body['requesterId'] === 'string' ? body['requesterId'].trim() : '';
      const kind = body['kind'];
      const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
      const builtSha = typeof body['builtSha'] === 'string' ? body['builtSha'] : undefined;

      if (!requesterId) {
        return jsonResponse({ error: 'requesterId is required' }, { status: 400 });
      }
      if (typeof kind !== 'string' || !VALID_KINDS.includes(kind as RestartGateKind)) {
        return jsonResponse(
          { error: `kind must be one of: ${VALID_KINDS.join(', ')}` },
          { status: 400 },
        );
      }

      const result = yield* Effect.promise(() =>
        getRestartGate().request({
          requesterId,
          kind: kind as RestartGateKind,
          reason,
          ...(builtSha === undefined ? {} : { builtSha }),
        }),
      );
      return jsonResponse(result);
    }),
  ),
);

const postClaimRoute = HttpRouter.add(
  'POST',
  '/api/restart-gate/claim',
  httpHandler(
    Effect.gen(function* () {
      const body = yield* readJsonBody;
      const requesterId = typeof body['requesterId'] === 'string' ? body['requesterId'].trim() : '';
      if (!requesterId) {
        return jsonResponse({ error: 'requesterId is required' }, { status: 400 });
      }
      const result = yield* Effect.promise(() => getRestartGate().claim(requesterId));
      return jsonResponse(result);
    }),
  ),
);

const postWithdrawRoute = HttpRouter.add(
  'POST',
  '/api/restart-gate/withdraw',
  httpHandler(
    Effect.gen(function* () {
      const body = yield* readJsonBody;
      const requesterId = typeof body['requesterId'] === 'string' ? body['requesterId'].trim() : '';
      if (!requesterId) {
        return jsonResponse({ error: 'requesterId is required' }, { status: 400 });
      }
      const result = yield* Effect.promise(() => getRestartGate().withdraw(requesterId));
      return jsonResponse(result);
    }),
  ),
);

const postApproveRoute = HttpRouter.add(
  'POST',
  '/api/restart-gate/approve',
  httpHandler(
    Effect.gen(function* () {
      // PAN-5007: the hold is checked here, not only in the CLI, so an agent
      // that calls this route directly cannot approve past it either.
      const hold = yield* Effect.promise(() => readRestartHold());
      if (hold) {
        return jsonResponse(
          {
            error: `Restarts are on hold: ${describeRestartHold(hold)}. Release with \`pan restart release\`.`,
            restartHold: hold,
          },
          { status: 409 },
        );
      }
      const result = yield* Effect.promise(() => getRestartGate().approve());
      return jsonResponse(result);
    }),
  ),
);

const getRestartGateRoute = HttpRouter.add(
  'GET',
  '/api/restart-gate',
  httpHandler(
    Effect.gen(function* () {
      const snapshot = yield* Effect.promise(() => getRestartGate().read());
      return jsonResponse(snapshot);
    }),
  ),
);

// PAN-8411: the stop door calls this before SIGTERM. The event is live only, so it cannot replay on the new
// server, and the answer never waits for a page.
const postRestartNoticeRoute = HttpRouter.add(
  'POST',
  '/api/system/restart-notice',
  httpHandler(
    Effect.gen(function* () {
      getEventStore().emitOnly({
        type: 'dashboard.lifecycle_started',
        timestamp: new Date().toISOString(),
        payload: { reason: 'planned restart', trigger: 'planned-restart' },
      });
      yield* Effect.sleep(`${RESTART_NOTICE_FLUSH_MS} millis`);
      return jsonResponse({ ok: true });
    }),
  ),
);

export const restartGateRouteLayer = Layer.mergeAll(
  postRequestRoute,
  postClaimRoute,
  postWithdrawRoute,
  postApproveRoute,
  getRestartGateRoute,
  postRestartNoticeRoute,
);
