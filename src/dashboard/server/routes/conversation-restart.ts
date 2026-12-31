/**
 * `POST /api/conversations/:name/restart` (`operate`, PAN-8349): restart the session of an idle conversation, so that
 * it starts with the current Overdeck tools. 200 `{ restarted: <name> }`; the refusals, each with `{ error }`, are in
 * `lib/overdeck/conversation-idle-restart.ts`. Only a person's press calls it; Overdeck never does by itself.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { restartIdleConversation } from '../../../lib/overdeck/conversation-idle-restart.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

export const conversationRestartRouteLayer = HttpRouter.add(
  'POST',
  '/api/conversations/:name/restart',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const name = (yield* HttpRouter.params)['name'] ?? '';
    const result = yield* Effect.promise(() => restartIdleConversation(name));
    return jsonResponse(result.body, { status: result.status });
  })),
);
