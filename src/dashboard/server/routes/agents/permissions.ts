import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import {
  deliverAgentMessage,
  deliverAgentPermissionDecision,
  getAgentRuntimeState,
  getAgentState,
} from '../../../../lib/agents.js';
import { getAgentJsonlPath, scanPendingInputs } from '../../../../lib/agent-enrichment.js';
import {
  answerOperatorDecision,
  isOperatorDecisionToolId,
  OPERATOR_DECISION_TOOL_ID_PREFIX,
  readOpenOperatorDecision,
} from '../../../../lib/cloister/operator-decision.js';
import { deliverPlanActionToSession } from '../../../../lib/overdeck/conversation-delivery.js';
import {
  answerSessionPaneChoice,
  captureSessionPaneChoice,
  type PendingPaneChoice,
  type SessionPaneChoiceResult,
} from '../../../../lib/session-pane-choice.js';
import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { DEFT_ESCALATION_TOOL_ID_PREFIX, DEFT_MENU_TOOL_ID_PREFIX } from '../../../../lib/deft/pending.js';
import { answerDeftEscalation, answerDeftMenu } from '../../../../lib/deft/pending-answer.js';
import { guardSessionPermissionAnswer } from '../../../../lib/overdeck/session-permission-guard.js';
import { recordPermissionAnswer } from '../../../../lib/permission-answer-record.js';
import { noteOperatorAnswer } from '../../../../lib/push/operator-answers.js';
import { liveFactoryQueueDeps, submitDecisionAnswer, teamDecisionRef, type FactoryQueueDeps } from '../../services/factory-queue.js';
import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import { permissionAnswerPathOf } from '../../permission-answer-path.js';
import { validateOrigin } from '../origin-validation.js';
import {
  buildPermissionActivityDetails,
  buildPermissionWaitingMessage,
  normalizePermissionRequestBody,
  parsePermissionResponseBehavior,
  permissionResolutionVerb,
  processPermissionResponse,
} from '../agent-permissions.js';
import {
  getAgentPendingQuestions,
  readJsonBody,
  validateAgentRuntimeEventAuth,
} from './shared.js';

interface AgentPaneChoiceDeps {
  getAgentState?: (agentId: string) => Promise<{ issueId: string } | null>;
  captureSessionPaneChoice?: (sessionName: string) => Promise<PendingPaneChoice | null>;
  answerSessionPaneChoice?: (
    sessionName: string,
    body: Record<string, unknown>,
  ) => Promise<SessionPaneChoiceResult>;
  emitActivityEntry?: typeof emitActivityEntry;
  /** PAN-7057: the path the answer came through. */
  via?: string;
}

export async function handleGetAgentPaneChoice(
  agentId: string,
  deps: AgentPaneChoiceDeps = {},
): Promise<SessionPaneChoiceResult> {
  if (!agentId.trim()) return { body: { error: 'missing agent id' }, status: 400 };
  const capture = deps.captureSessionPaneChoice ?? captureSessionPaneChoice;
  const paneChoice = await capture(agentId);
  return paneChoice
    ? { body: { pending: true, ...paneChoice } }
    : { body: { pending: false } };
}

export async function handlePostAgentPaneChoice(
  agentId: string,
  body: Record<string, unknown>,
  deps: AgentPaneChoiceDeps = {},
): Promise<SessionPaneChoiceResult> {
  if (!agentId.trim()) return { body: { error: 'missing agent id' }, status: 400 };
  const readAgentState = deps.getAgentState
    ?? (async (id: string) => getAgentState(id));
  const agentState = await readAgentState(agentId);
  if (!agentState) return { body: { error: `Agent ${agentId} not found` }, status: 404 };

  let isPermission = false; // PAN-7057: the guard records a permission answer itself.
  const answer = deps.answerSessionPaneChoice ?? ((name: string, choice: Record<string, unknown>) => answerSessionPaneChoice(name, choice, {
    permissionGuard: (session, prompt, picked, confirmedSince) => {
      isPermission = true;
      return guardSessionPermissionAnswer(session, prompt, picked, confirmedSince, { via: deps.via ?? 'Overdeck', issueId: agentState.issueId });
    },
  }));
  const result = await answer(agentId, body);
  const answeredLabel = result.body['answeredLabel'];
  if (!isPermission && result.status === undefined && result.body['ok'] === true && typeof answeredLabel === 'string') {
    (deps.emitActivityEntry ?? emitActivityEntry)({
      source: 'dashboard',
      level: 'info',
      audience: 'timeline',
      issueId: agentState.issueId,
      message: `Operator answered ${agentId}'s pane menu: ${answeredLabel}`,
    });
  }
  return result;
}

export const getAgentPaneChoiceRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/pane-choice',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const result = yield* Effect.promise(() => handleGetAgentPaneChoice(params['id'] ?? ''));
    return jsonResponse(result.body, { status: result.status });
  })),
);

export const postAgentPaneChoiceRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/pane-choice',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 });
    }
    const params = yield* HttpRouter.params;
    const body = (yield* readJsonBody) as Record<string, unknown>;
    const result = yield* Effect.promise(() => handlePostAgentPaneChoice(params['id'] ?? '', body, { via: permissionAnswerPathOf(request) }));
    return jsonResponse(result.body, { status: result.status });
  })),
);

// ─── Route: GET /api/agents/:id/pending-questions ────────────────────────────

export const getAgentPendingQuestionsRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/pending-questions',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';

    const questions = yield* Effect.promise(() => getAgentPendingQuestions(id));
    return jsonResponse({ pending: questions.length > 0, questions });
  })),
);

// ─── Route: POST /api/agents/:id/answer-question (PAN-1520) ──────────────────
//
// Operator answer for an AskUserQuestion the agent is blocked on. The Phase 1
// hook (sync-sources/hooks/ask-user-question-hook) denies the upstream tool
// call to prevent silent corruption (upstream returns option #1 under
// --dangerously-skip-permissions), so by the time this endpoint is hit the
// agent has restated the question as plain text and is waiting on a normal
// user message. We compose that user message from the chosen option labels
// and deliver it through the standard message pipeline.
//
// Body: { answers: string[], toolUseId?: string }  — one chosen-option label per
// question; toolUseId picks the question set (PAN-4383: an operator decision).
// PAN-6520 D-11: with `exactToolUseId` (the team paths), an unmatched toolUseId is
// `409 decision-closed` instead of the first-question fallback, and a failed
// AskUserQuestion delivery is `502 delivery-failed`; without it nothing changes.

export async function handlePostAgentAnswerQuestion(
  id: string,
  body: Record<string, unknown>,
  opts: { exactToolUseId?: boolean } = {},
): Promise<{ body: Record<string, unknown>; status?: number }> {
  if (!id.trim()) return { body: { error: 'missing agent id' }, status: 400 };
  const answers = body['answers'];
  if (!Array.isArray(answers) || answers.length === 0) {
    return { body: { error: 'answers array required' }, status: 400 };
  }
  if (!answers.every((a): a is string => typeof a === 'string' && a.length > 0)) {
    return { body: { error: 'every answer must be a non-empty string' }, status: 400 };
  }
  const toolUseId = typeof body['toolUseId'] === 'string' ? body['toolUseId'] : undefined;

  const pendingQuestions = await getAgentPendingQuestions(id);
  const matched = toolUseId ? pendingQuestions.find((q) => q.toolId === toolUseId) : undefined;
  const deftToolId = toolUseId?.startsWith(DEFT_ESCALATION_TOOL_ID_PREFIX) || toolUseId?.startsWith(DEFT_MENU_TOOL_ID_PREFIX);
  if (!matched && (isOperatorDecisionToolId(toolUseId) || deftToolId || (opts.exactToolUseId && toolUseId !== undefined))) {
    return { body: { error: 'This decision was already answered or withdrawn', code: 'decision-closed' }, status: 409 };
  }
  if (pendingQuestions.length === 0) {
    return { body: { error: 'No pending questions found for this agent' }, status: 404 };
  }
  const questionSet = matched ?? pendingQuestions[0];

  // PAN-4849: a Deft escalation is answered by rewriting its file; a Deft menu by its exact label.
  if (questionSet.toolId.startsWith(DEFT_ESCALATION_TOOL_ID_PREFIX)) {
    return answerDeftEscalation(id, questionSet.toolId, answers[0]);
  }
  if (questionSet.toolId.startsWith(DEFT_MENU_TOOL_ID_PREFIX)) {
    return answerDeftMenu(id, questionSet.toolId, answers[0], questionSet.questions[0]?.options.map((o) => o.label) ?? []);
  }

  // PAN-4383: a `pan ask` decision closes in the journal only once the answer
  // actually reached the agent.
  if (isOperatorDecisionToolId(questionSet.toolId)) {
    const questionId = questionSet.toolId.slice(OPERATOR_DECISION_TOOL_ID_PREFIX.length);
    const question = questionSet.questions[0]?.question ?? '';
    const message = `Operator answered your decision request (${questionId}):\n\nQ: ${question}\nA: ${answers[0]}`;
    const result = await deliverAgentMessage(id, message, 'operator-decision-answer');
    if (!result.ok) {
      return { body: { error: result.failure ?? 'delivery failed', code: 'delivery-failed' }, status: 502 };
    }
    // PAN-5111: the push history credits this answer to the question it reached.
    noteOperatorAnswer(`auq:${questionSet.toolId}`);
    const workspace = getAgentState(id)?.workspace;
    const decision = workspace ? readOpenOperatorDecision(workspace) : null;
    if (workspace && decision?.questionId === questionId) {
      answerOperatorDecision(workspace, decision, answers[0], 'dashboard-answer');
    }
    return { body: { success: true, agentId: id, delivered: 1 } };
  }

  const questions = questionSet.questions;
  const lines: string[] = [];
  for (let i = 0; i < answers.length && i < questions.length; i++) {
    const q = questions[i].question ?? `Question ${i + 1}`;
    lines.push(`Q: ${q}\nA: ${answers[i]}`);
  }
  const message = `Operator answered the pending question${answers.length > 1 ? 's' : ''}:\n\n${lines.join('\n\n')}`;

  const delivery = await deliverAgentMessage(id, message, 'ask-user-question-answer');
  // PAN-5111: note the question the handler answered, never a stale caller id.
  if (delivery.ok) noteOperatorAnswer(`auq:${questionSet.toolId}`);
  else if (opts.exactToolUseId) return { body: { error: delivery.failure ?? 'delivery failed', code: 'delivery-failed' }, status: 502 };
  // PAN-6149 D-20: additive; the Linear reply module reports a failed delivery instead of "Sent".
  return { body: { success: true, agentId: id, delivered: answers.length, deliveryOk: delivery.ok } };
}

export const postAgentAnswerQuestionRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/answer-question',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const body = (yield* readJsonBody) as Record<string, unknown>;
    const id = params['id'] ?? '';
    // PAN-6520 D-7: on a shared project the host operator's answer goes through the claim door; elsewhere it is unchanged.
    const result = yield* Effect.promise(() => answerQuestionForOperator(id, body));
    return jsonResponse(result.body, { status: result.status });
  })),
);

/** PAN-6520 D-7(b): the host operator's answer. A shared project's decision passes the claim door; any other keeps the main path. */
export async function answerQuestionForOperator(id: string, body: Record<string, unknown>, deps: FactoryQueueDeps = liveFactoryQueueDeps()) {
  const toolUseId = typeof body['toolUseId'] === 'string' ? body['toolUseId'] : undefined;
  const ref = await teamDecisionRef(id, toolUseId, deps);
  if (ref === null) return handlePostAgentAnswerQuestion(id, body);
  const ownerRevision = typeof body['ownerRevision'] === 'number' && Number.isInteger(body['ownerRevision']) ? body['ownerRevision'] : null;
  return submitDecisionAnswer({ kind: 'operator' }, ref, {
    ownerRevision,
    requestPath: `/api/agents/${id}/answer-question`,
    deliver: () => handlePostAgentAnswerQuestion(id, { ...body, toolUseId: ref.decisionId }, { exactToolUseId: true }),
  }, deps);
}

// ─── Route: POST /api/agents/:id/plan-action (PAN-1520 FR-4) ─────────────────
//
// Agent-scoped mirror of POST /api/conversations/:name/plan-action. The native
// ExitPlanMode approval menu is answered with raw keystrokes (1/2/3/4), not a
// text message, so the conversation delivery door can't serve it — and the
// existing route is conversation-name-scoped. Guarded on the agent actually
// having a pending ExitPlanMode so a stale dashboard click can never inject
// keystrokes into a session that has already moved on.
//
// Body: { action: 'approve-auto' | 'approve-manual' | 'reject-ultraplan' | 'reject-feedback', feedback?: string }

export const postAgentPlanActionRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/plan-action',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!id.trim()) {
      return jsonResponse({ error: 'missing agent id' }, { status: 400 });
    }
    const body = (yield* readJsonBody) as Record<string, unknown>;
    const action = typeof body['action'] === 'string' ? body['action'] : '';
    const feedback = typeof body['feedback'] === 'string' ? body['feedback'].trim() : '';

    let agentState: ReturnType<typeof getAgentState>;
    try {
      agentState = getAgentState(id);
    } catch {
      agentState = null;
    }
    if (!agentState) {
      return jsonResponse({ error: 'Agent not found' }, { status: 404 });
    }

    const jsonlPath = yield* Effect.promise(() => getAgentJsonlPath(id));
    const scan = jsonlPath
      ? yield* Effect.promise(() => scanPendingInputs(jsonlPath))
      : null;
    if (!scan?.exitPlanModePending) {
      return jsonResponse({ error: 'No pending plan approval for this agent' }, { status: 409 });
    }

    const error = yield* Effect.promise(() => deliverPlanActionToSession(id, action, feedback));
    if (error) {
      return jsonResponse({ error }, { status: 400 });
    }
    emitActivityEntry({
      source: 'dashboard',
      level: 'info',
      audience: 'timeline',
      issueId: agentState.issueId,
      message: `Operator ${action.startsWith('approve') ? 'approved' : 'requested changes to'} ${id}'s plan from the dashboard`,
    });
    return jsonResponse({ success: true, agentId: id, action });
  })),
);

/** One row per request: the answer replaces the request, which takes it out of Needs you. */
function permissionActivityId(requestId: string): string {
  return `permission-request:${requestId}`;
}

export const postInternalAgentPermissionRequestRoute = HttpRouter.add(
  'POST',
  '/api/internal/agents/:id/permissions/request',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!id.trim()) {
      return jsonResponse({ ok: false, error: 'missing agent id' }, { status: 400 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    // PAN-5754 D-16: the internal token, or the agent's own agent token (an isolated agent has no internal token).
    const auth = yield* Effect.promise(() => validateAgentRuntimeEventAuth(request, id));
    if (!auth.ok) return auth.response;

    const body = (yield* readJsonBody) as Record<string, unknown>;
    const normalized = normalizePermissionRequestBody(body);
    if (!normalized.ok) {
      return jsonResponse({ ok: false, error: normalized.error }, { status: 400 });
    }
    const { requestId, toolName, description, inputPreview } = normalized.value;

    const readModel = yield* ReadModelService;
    const existing = yield* readModel.getChannelPermissionRequest(requestId);
    if (existing) {
      if (existing.agentId !== id) {
        return jsonResponse({ ok: false, error: `request ${requestId} already belongs to ${existing.agentId}` }, { status: 409 });
      }
      return jsonResponse({ ok: true, duplicate: true });
    }

    const agentState = getAgentState(id);
    if (!agentState) {
      return jsonResponse({ ok: false, error: `agent ${id} not found` }, { status: 404 });
    }
    const runtimeState = yield* getAgentRuntimeState(id);
    const issueId = runtimeState?.currentIssue ?? agentState.issueId;

    const eventStore = yield* EventStoreService;
    const timestamp = new Date().toISOString();
    yield* eventStore.append({
      type: 'agent.permission_requested',
      timestamp,
      payload: {
        requestId,
        agentId: id,
        issueId,
        toolName,
        description,
        inputPreview,
        createdAt: timestamp,
      },
    } as never);
    yield* eventStore.append({
      type: 'agent.waiting_started',
      timestamp,
      payload: {
        agentId: id,
        reason: 'tool_permission',
        message: buildPermissionWaitingMessage(toolName, description),
      },
    } as never);

    emitActivityEntry({
      id: permissionActivityId(requestId),
      source: 'dashboard',
      level: 'warn',
      audience: 'feed',
      needsYou: true,
      message: `Permission requested for ${toolName}`,
      details: buildPermissionActivityDetails(description, inputPreview),
      issueId,
    });

    return jsonResponse({ ok: true });
  })),
);

export const postAgentPermissionResponseRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/permissions/:requestId/respond',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const requestId = params['requestId'] ?? '';
    if (!id.trim() || !requestId.trim()) {
      return jsonResponse({ ok: false, error: 'missing agent id or request id' }, { status: 400 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) {
      return jsonResponse({ ok: false, error: originCheck.error }, { status: 403 });
    }

    const body = (yield* readJsonBody) as Record<string, unknown>;
    const behaviorResult = parsePermissionResponseBehavior(body);
    if (!behaviorResult.ok) {
      return jsonResponse({ ok: false, error: behaviorResult.error }, { status: 400 });
    }
    const behavior = behaviorResult.value;

    const readModel = yield* ReadModelService;
    const eventStore = yield* EventStoreService;
    const result = yield* Effect.promise(() => processPermissionResponse(
      {
        getPendingRequest: (permissionRequestId) =>
          Effect.runPromise(readModel.getChannelPermissionRequest(permissionRequestId)),
        getResolvedDecision: (permissionRequestId) =>
          Effect.runPromise(readModel.getResolvedChannelPermissionDecision(permissionRequestId)),
        appendResolutionEvents: async (pendingRequest, decisionBehavior) => {
          const timestamp = new Date().toISOString();
          await Effect.runPromise(eventStore.append({
            type: 'agent.permission_resolved',
            timestamp,
            payload: {
              requestId: pendingRequest.requestId,
              agentId: pendingRequest.agentId,
              issueId: pendingRequest.issueId,
              behavior: decisionBehavior,
            },
          } as never));
          await Effect.runPromise(eventStore.append({
            type: 'agent.waiting_cleared',
            timestamp,
            payload: {
              agentId: pendingRequest.agentId,
              clearedBy: 'tool_resumed',
            },
          } as never));
        },
        deliverDecision: (agentId, permissionRequestId, decisionBehavior) =>
          deliverAgentPermissionDecision(agentId, permissionRequestId, decisionBehavior),
        emitResolvedActivity: (pendingRequest, decisionBehavior) => {
          // PAN-7057: the answer's row carries no command; the same id takes the request out of Needs you.
          recordPermissionAnswer({
            subject: pendingRequest.agentId,
            kind: 'agent',
            issueId: pendingRequest.issueId,
            toolName: pendingRequest.toolName,
            since: pendingRequest.createdAt,
            answeredAt: new Date().toISOString(),
            answer: permissionResolutionVerb(decisionBehavior),
            via: permissionAnswerPathOf(request),
          }, (entry) => emitActivityEntry({
            ...entry,
            id: permissionActivityId(pendingRequest.requestId),
            level: decisionBehavior === 'allow' ? 'success' : 'warn',
          }));
        },
      },
      {
        agentId: id,
        requestId,
        behavior,
        confirmedSince: body['confirmedSince'],
      },
    ));

    return jsonResponse(result.body, { status: result.status });
  })),
);
