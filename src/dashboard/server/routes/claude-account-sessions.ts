/**
 * PAN-6352 WI-7: the account-switch banner's two routes.
 *
 * - `GET /api/plan-usage/accounts/stranded` — the live Claude Code sessions
 *   still on an old sign-in, plus failed-move rows.
 * - `POST /api/plan-usage/accounts/move-stranded` — move some or all of them.
 * - `POST /api/plan-usage/accounts/move-for-use` — PAN-6360: move one session
 *   because a process other than the dashboard (`pan tell`, `pan resume`) is
 *   about to use it. Answers `{ outcome, error? }` (StrandedUseOutcome).
 *
 * Both are admin-only: deliberately absent from ROUTE_SCOPES (D-9), same as
 * every other route in plan-usage-accounts.ts, so agent, phone and connector
 * tokens get 403. Neither depends on the plan-usage service (no `refusePeer`
 * here): they work with usage tracking off.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import type { StrandedUseTrigger } from '../../../lib/claude-account-use.js';
import { listStrandedSessions, moveStrandedSessionForUse, moveStrandedSessions, MoveAlreadyRunningError } from '../services/claude-account-sessions.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

const MAX_MOVE_KEYS = 100;
const USE_TRIGGERS: ReadonlySet<string> = new Set<StrandedUseTrigger>(['composer', 'message', 'resume', 'refusal']);

/** `empty`: no body sent (move all is the right default). `invalid`: unparseable JSON, a 400. */
type JsonBodyResult = { kind: 'empty' } | { kind: 'parsed'; value: unknown } | { kind: 'invalid' };

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return { kind: 'empty' } as const satisfies JsonBodyResult;
  try {
    return { kind: 'parsed', value: JSON.parse(text) as unknown } as const satisfies JsonBodyResult;
  } catch {
    return { kind: 'invalid' } as const satisfies JsonBodyResult;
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

    const parsedBody = yield* readJsonBody;
    if (parsedBody.kind === 'invalid') return jsonResponse({ error: 'Invalid JSON body' }, { status: 400 });
    if (parsedBody.kind === 'parsed' && (typeof parsedBody.value !== 'object' || parsedBody.value === null || Array.isArray(parsedBody.value))) {
      return jsonResponse({ error: 'Expected a JSON object body' }, { status: 400 });
    }
    const body = (parsedBody.kind === 'parsed' ? parsedBody.value : undefined) as { keys?: unknown } | undefined;
    const keys = body?.keys;
    if (
      keys !== undefined
      && (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_MOVE_KEYS
        || !keys.every((key): key is string => typeof key === 'string' && key !== ''))
    ) {
      return jsonResponse({ error: `Expected { keys?: string[] } with 1 to ${MAX_MOVE_KEYS} non-empty strings` }, { status: 400 });
    }
    const uniqueKeys = keys ? [...new Set(keys)] : null;

    return yield* Effect.promise(async () => {
      try {
        return jsonResponse(await moveStrandedSessions(uniqueKeys));
      } catch (error) {
        if (error instanceof MoveAlreadyRunningError) return jsonResponse({ error: 'A move is already running' }, { status: 409 });
        throw error;
      }
    });
  })),
);

const moveForUseRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/move-for-use',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });

    const parsedBody = yield* readJsonBody;
    const body = parsedBody.kind === 'parsed' ? parsedBody.value as { key?: unknown; trigger?: unknown } | null : null;
    const key = body?.key;
    const trigger = body?.trigger;
    if (typeof key !== 'string' || key === '' || typeof trigger !== 'string' || !USE_TRIGGERS.has(trigger)) {
      return jsonResponse({ error: 'Expected { key: string, trigger: "composer" | "message" | "resume" | "refusal" }' }, { status: 400 });
    }
    return jsonResponse(yield* Effect.promise(() => moveStrandedSessionForUse(key, trigger as StrandedUseTrigger)));
  })),
);

export const claudeAccountSessionsRouteLayer = Layer.mergeAll(strandedSessionsRoute, moveStrandedRoute, moveForUseRoute);
