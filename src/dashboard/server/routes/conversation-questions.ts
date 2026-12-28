/**
 * PAN-7670: GET /api/conversations/:name/questions — what the operator asked in the whole conversation, the
 * answer to each, and what is new or still open. While `complete` is false the transcript is still being read:
 * ask again.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { jsonResponse } from '../http-helpers.js';
import { readConversationQuestions } from '../services/conversation/questions.js';
import { validateOrigin } from './origin-validation.js';

export const conversationQuestionsRouteLayer = HttpRouter.add(
  'GET',
  '/api/conversations/:name/questions',
  Effect.gen(function* () {
    const originCheck = validateOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const conv = getConversationByName(decodeURIComponent(params['name'] ?? ''));
    if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    return jsonResponse(yield* Effect.promise(() => readConversationQuestions(conv)));
  }),
);
