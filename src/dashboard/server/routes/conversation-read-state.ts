/**
 * PAN-7135: the only write door for a conversation's read state. `read`: it came
 * into view, or **Mark as read**. `seen`: it was in view until now. `unread`:
 * **Mark as unread**. The answer is the state after the report.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { applyReadAction, type ReadAction } from '../../../lib/overdeck/conversation-read-actions.js';
import { validateOrigin } from './origin-validation.js';

const READ_ACTIONS: readonly unknown[] = ['read', 'seen', 'unread'] satisfies ReadAction[];

function actionOf(text: string): ReadAction | null {
  try {
    const action = (JSON.parse(text) as { action?: unknown } | null)?.action;
    return READ_ACTIONS.includes(action) ? action as ReadAction : null;
  } catch {
    return null;
  }
}

export const conversationReadStateRouteLayer = HttpRouter.add(
  'POST',
  '/api/conversations/:name/read-state',
  Effect.gen(function* () {
    // First, before the body is read: a turn that ends after this moment was not seen.
    const receivedAtMs = Date.now();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const name = decodeURIComponent(params['name'] ?? '');
    const action = actionOf(yield* request.text);
    if (!action) return jsonResponse({ error: 'action must be read, seen or unread' }, { status: 400 });
    const state = yield* Effect.promise(() => applyReadAction(name, action, receivedAtMs));
    return state ? jsonResponse(state) : jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  }),
);
