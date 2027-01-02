/**
 * PAN-6058: redeem one Codex reset credit.
 *
 * - `POST /api/plan-usage/reset-credits/redeem` `{ accountKey: 'codex:native',
 *   idempotencyKey }`: consume one banked Codex reset credit for the native
 *   login (D-3). Claude documents no request for this, and a pool account's
 *   credit is not offered yet.
 *   The browser mints the UUID once per confirmed click and reuses it on a
 *   retry, so a retry never spends a second credit. Answers
 *   `{ outcome, message, snapshot }`; 409 when the Codex login changed since
 *   the count was read; 504 `retryable` when Codex did not answer.
 *
 * Admin-only by default: absent from ROUTE_SCOPES (D-9), which keeps agents
 * and connectors out. A paired phone is a person, but its token has no admin
 * scope, so a button there is not built yet. A peer dashboard answers 409
 * (D-2a). Fixture mode answers from the fixture and never starts the
 * app-server (D-12).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { peerWords } from '../../../lib/trial/shared-things.js';
import { jsonResponse } from '../http-helpers.js';
import {
  RedeemLoginError,
  RedeemTransportError,
  redeemCodexResetCredit,
  type RedeemResult,
} from '../services/plan-usage-reset-credits.js';
import {
  getPlanUsageSnapshot,
  isPlanUsageFixtureMode,
  isPlanUsageServiceRunning,
  redactSnapshotEmails,
} from '../services/plan-usage-service.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
});

type RedeemAttempt = { ok: true; result: RedeemResult } | { ok: false; error: unknown };

const redeemRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/reset-credits/redeem',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!hasInternalToken(request.headers as HeaderMap)) {
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    }
    const body = (yield* readJsonBody) as { accountKey?: unknown; idempotencyKey?: unknown } | undefined;
    if (body?.accountKey !== 'codex:native') {
      return jsonResponse({ error: 'Overdeck redeems reset credits for the Codex sign-in only' }, { status: 400 });
    }
    const idempotencyKey = body.idempotencyKey;
    if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) {
      return jsonResponse({ error: 'idempotencyKey must be a UUID' }, { status: 400 });
    }
    if (!isPlanUsageServiceRunning() && !isPlanUsageFixtureMode()) {
      return jsonResponse({ error: peerWords('Plan usage runs on the primary dashboard only') }, { status: 409 });
    }
    const attempt: RedeemAttempt = yield* Effect.promise(() => redeemCodexResetCredit(idempotencyKey).then(
      (result): RedeemAttempt => ({ ok: true, result }),
      (error: unknown): RedeemAttempt => ({ ok: false, error }),
    ));
    if (!attempt.ok) {
      if (attempt.error instanceof RedeemLoginError) return jsonResponse({ error: attempt.error.message }, { status: 409 });
      if (attempt.error instanceof RedeemTransportError) {
        return jsonResponse(
          { error: 'Codex did not answer. Retry uses the same request, so a second credit is never used.', retryable: true },
          { status: 504 },
        );
      }
      return jsonResponse({ error: 'Redeem failed' }, { status: 500 });
    }
    const snapshot = getPlanUsageSnapshot();
    return jsonResponse({ ...attempt.result, snapshot: snapshot ? redactSnapshotEmails(snapshot) : null });
  })),
);

export const planUsageCreditsRouteLayer = Layer.mergeAll(redeemRoute);
