/**
 * PAN-5852 Edit from here:
 *   GET  /api/conversations/:name/rewind/options?messageId=  (read:conversations)
 *   POST /api/conversations/:name/rewind                     (operate)
 * The service (services/conversation-rewind.ts) owns every decision.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { getRewindOptions, performRewind } from '../services/conversation-rewind.js';
import { validateOrigin } from './origin-validation.js';

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

const optionsRoute = HttpRouter.add(
  'GET',
  '/api/conversations/:name/rewind/options',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const messageId = new URL(request.url, 'http://localhost').searchParams.get('messageId') ?? '';
    return yield* Effect.promise(() => getRewindOptions(safeDecode(params['name'] ?? ''), messageId));
  }),
);

const rewindRoute = HttpRouter.add(
  'POST',
  '/api/conversations/:name/rewind',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const text = yield* request.text;
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid body');
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, { status: 400 });
    }
    return yield* Effect.promise(() => performRewind(safeDecode(params['name'] ?? ''), body));
  }),
);

export const conversationRewindRouteLayer = Layer.mergeAll(optionsRoute, rewindRoute);
