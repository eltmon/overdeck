/**
 * PAN-6352 WI-7: the account-switch banner's two routes.
 *
 * - `GET /api/plan-usage/accounts/stranded` — the live Claude Code sessions
 *   still on an old sign-in, plus failed-move rows.
 * - `POST /api/plan-usage/accounts/move-stranded` — move some or all of them.
 *
 * Both are admin-only: deliberately absent from ROUTE_SCOPES (D-9), same as
 * every other route in plan-usage-accounts.ts, so agent, phone and connector
 * tokens get 403. Neither depends on the plan-usage service (no `refusePeer`
 * here): they work with usage tracking off.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { listStrandedSessions, moveStrandedSessions, MoveAlreadyRunningError } from '../services/claude-account-sessions.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

const MAX_MOVE_KEYS = 100;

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

/** Internal token, or a trusted browser Origin; null when allowed. */
function refuseOrigin(request: HttpServerRequest.HttpServerRequest): string | null {
  if (hasInternalToken(request.headers as HeaderMap)) return null;
  const check = validateOrigin(request);
  return check.ok ? null : check.error ?? 'Origin not allowed';
}

const strandedSessionsRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/accounts/stranded',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(yield* Effect.promise(() => listStrandedSessions()));
  })),
);

const moveStrandedRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/move-stranded',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });

    const body = (yield* readJsonBody) as { keys?: unknown } | undefined;
    const keys = body?.keys;
    if (
      keys !== undefined
      && (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_MOVE_KEYS
        || !keys.every((key): key is string => typeof key === 'string' && key !== ''))
    ) {
      return jsonResponse({ error: `Expected { keys?: string[] } with 1 to ${MAX_MOVE_KEYS} non-empty strings` }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
      try {
        return jsonResponse(await moveStrandedSessions(keys ?? null));
      } catch (error) {
        if (error instanceof MoveAlreadyRunningError) return jsonResponse({ error: 'A move is already running' }, { status: 409 });
        throw error;
      }
    });
  })),
);

export const claudeAccountSessionsRouteLayer = Layer.mergeAll(strandedSessionsRoute, moveStrandedRoute);
