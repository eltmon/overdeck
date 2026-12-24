/**
 * PAN-7201: the routes for questions an agent asks without stopping
 * (`services/agent-questions.ts` holds the rules).
 *
 * - `POST /api/questions` (`tell`): ask. An agent token asks for itself; the
 *   internal token asks for the agent or conversation named in `from`.
 * - `GET /api/questions` (`read:conversations`): the questions that still have
 *   a card, plus the ids of those that ended lately. An agent token sees only
 *   its own.
 * - `POST /api/questions/:id/resolve` (`tell`): the asker closes its question.
 * - `POST /api/questions/:id/answer` and `/dismiss` (`approve`): the operator
 *   only. The scope row is not enough, because a conversation's agent token
 *   holds `approve`, so the service also refuses every credential that is not
 *   a person's own.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { agentQuestions, type AgentQuestionService, type QuestionResult } from '../services/agent-questions.js';
import { wakeNeedsYouWatch } from '../services/needs-you-state.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = (result: QuestionResult) => noStore(jsonResponse(result.body, { status: result.status }));

function jsonObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type Write = (credential: DashboardCredential | null, id: string, body: Record<string, unknown>) => QuestionResult | Promise<QuestionResult>;

const write = (run: Write) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnsafeDashboardMutationRequest(request);
  if (authError) return noStore(authError);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  const body = jsonObject(yield* request.text);
  const credential = resolveRequestCredential(request);
  const result = yield* Effect.promise(async () => run(credential, id, body));
  // Also after a refusal: a failed delivery changed the question as well. Here and not in the service,
  // which `needs-you-state.ts` reads.
  wakeNeedsYouWatch('questions');
  return answered(result);
}));

export function makeAgentQuestionsRouteLayer(service: AgentQuestionService) {
  return Layer.mergeAll(
    HttpRouter.add(
      'GET',
      '/api/questions',
      httpHandler(Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authError = rejectUnauthorizedDashboardRequest(request);
        if (authError) return noStore(authError);
        const credential = resolveRequestCredential(request);
        return answered(yield* Effect.promise(() => service.list(credential)));
      })),
    ),
    HttpRouter.add('POST', '/api/questions', write((credential, _id, body) => service.ask(credential, body))),
    HttpRouter.add('POST', '/api/questions/:id/answer', write((credential, id, body) => service.answer(credential, id, body))),
    HttpRouter.add('POST', '/api/questions/:id/resolve', write((credential, id, body) => service.resolve(credential, id, body))),
    HttpRouter.add('POST', '/api/questions/:id/dismiss', write((credential, id) => service.dismiss(credential, id))),
  );
}

export const agentQuestionsRouteLayer = makeAgentQuestionsRouteLayer(agentQuestions);
