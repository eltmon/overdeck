/** PAN-7110 WI-4: the archived children of one conversation, read when the list opens its archived line (D-7). */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { listArchivedChildren } from '../../../lib/overdeck/conversation-archived-children.js';
import { validateOrigin } from './origin-validation.js';

export const conversationArchivedChildrenRouteLayer = HttpRouter.add(
  'GET',
  '/api/conversations/:name/archived-children',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const name = decodeURIComponent(params['name'] ?? '');
    const conversations = yield* Effect.promise(() => listArchivedChildren(name));
    if (!conversations) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    return jsonResponse({ conversations });
  }),
);
