/**
 * PAN-7135: the only write door for a conversation's read state. `read`: it came
 * into view, or **Mark as read**. `seen`: it was in view until now. `unread`:
 * **Mark as unread**. The answer is the state after the report.
 *
 * PAN-7670: `answers` names the answers that were on screen, or `"all"` for the row menu's **Mark as read**.
 * PAN-7734: `done` names the questions of the agent that the operator marked **Done** in "My questions".
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { markQuestionsDone } from '../../../lib/overdeck/conversation-done-questions.js';
import { applyReadAction, type ReadAction } from '../../../lib/overdeck/conversation-read-actions.js';
import { canBeUnread } from '../../../lib/overdeck/conversation-read-state.js';
import { markAnswersSeen } from '../../../lib/overdeck/conversation-seen-answers.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { clearNewAnswers, recountNewAnswers } from '../services/new-answer-counts.js';
import { validateOrigin } from './origin-validation.js';

const READ_ACTIONS: readonly unknown[] = ['read', 'seen', 'unread'] satisfies ReadAction[];

/** Of `answers` and of `done`. */
const MAX_IDS = 200;
const MAX_ID_CHARS = 200;

function bodyOf(text: string): { action?: unknown; answers?: unknown; done?: unknown } {
  try {
    return (JSON.parse(text) as object | null) ?? {};
  } catch {
    return {};
  }
}

const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_IDS && value.every((id) => typeof id === 'string' && id !== '' && id.length <= MAX_ID_CHARS);
const isAnswers = (value: unknown): value is string[] | 'all' => value === 'all' || isIds(value);

function storeSeenAnswers(name: string, answers: string[] | 'all', seenAtMs: number): void {
  const conv = getConversationByName(name);
  if (!conv || !canBeUnread(conv)) return;
  markAnswersSeen(name, answers, seenAtMs);
  if (answers === 'all') clearNewAnswers(name);
  else void recountNewAnswers(name);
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
    const { action, answers, done } = bodyOf(yield* request.text);
    if (!READ_ACTIONS.includes(action)) return jsonResponse({ error: 'action must be read, seen or unread' }, { status: 400 });
    if (answers !== undefined && !isAnswers(answers)) {
      return jsonResponse({ error: `answers must be "all" or at most ${MAX_IDS} message ids` }, { status: 400 });
    }
    if (done !== undefined && (!isIds(done) || done.length === 0)) {
      return jsonResponse({ error: `done must be 1 to ${MAX_IDS} message ids` }, { status: 400 });
    }
    const state = yield* Effect.promise(() => applyReadAction(name, action as ReadAction, receivedAtMs));
    if (state && answers !== undefined) storeSeenAnswers(name, answers, receivedAtMs);
    // Also for a conversation without an unread mark: its questions wait all the same.
    if (state && done !== undefined) markQuestionsDone(name, done, receivedAtMs);
    return state ? jsonResponse(state) : jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  }),
);
