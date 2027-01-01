/**
 * The shared-queue routes (PRD PAN-6520 D-14): what a teammate and the host operator use to read a shared project's
 * queue, answer its decisions and change task ownership. The judgment lives in `services/factory-queue.ts`; these
 * routes authenticate, authorize the resource through `authorizeRequest` from `team-member.ts` (a refusal answers
 * 403 `{ error: 'team-forbidden', reason }` or 503 `{ error: 'team-unavailable' }` and, for a member, appends one
 * `denied` team audit line), parse the body and call the door. Every answer carries `Cache-Control: no-store`.
 *
 * - `GET /api/team/projects/:projectKey/queue` (`read`): `buildQueue`, the shared queue.
 * - `POST …/issues/:issueId/answer` (`act`): body `{ agentId, decisionId, ownerRevision, answers }`. A member answer
 *   that starts with `/` answers 403 `composer-command` (PAN-630 D-10 guard). Any other one that may be given now
 *   (`checkDecisionAnswer`) waits in "To approve": 202 `{ waiting: true, id, message }`, or 429 `{ error, code }`; the
 *   door of `services/team-door.ts` gives it after the yes, and only then is the task claimed (PAN-7885). The operator's
 *   goes at once through `submitDecisionAnswer`, which delivers with `exactToolUseId: true` (D-11).
 * - `POST …/issues/:issueId/owner` (`act`): body `{ expectedRevision, owner }`; `transferOwnership`.
 *
 * In a peer dashboard process each route answers 503 `team-primary-only` before any other work (D-19, NFR-4).
 * Mutations pass the dashboard mutation guard (JSON content type; CSRF for a cookie-borne member). A malformed body
 * answers 400 and appends nothing. The host operator reaches these routes through the ordinary admin check; a member
 * passes the gate only because they are member routes (`team-member-fence.ts`). Nothing here takes the principal from
 * a header, query or body. Doors are injectable (`_setTeamQueueRouteDepsForTests`).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import type { TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import type { WorkOwner } from '../../../lib/teams/work-ownership.js';
import { jsonResponse } from '../http-helpers.js';
import { gatePathnameCased } from '../route-scopes.js';
import {
  buildQueue,
  checkDecisionAnswer,
  liveFactoryQueueDeps,
  submitDecisionAnswer,
  TEAM_PRIMARY_ONLY_BODY,
  transferOwnership,
  type FactoryQueueDeps,
} from '../services/factory-queue.js';
import { admitTeamRequest, answerText, teamAdmissionAnswer } from '../services/team-door.js';
import { handlePostAgentAnswerQuestion } from './agents/permissions.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { auditMemberRefusal, authorizeRequest, refusalResponse } from './team-member.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

export interface TeamQueueRouteDeps {
  queueDeps(): FactoryQueueDeps;
  /** The approval gate, for the answer of a member. */
  admit: typeof admitTeamRequest;
  /** The answer door (`handlePostAgentAnswerQuestion`), for the operator. */
  answerDoor(agentId: string, body: Record<string, unknown>, opts: { exactToolUseId: true }): Promise<{ status?: number; body: Record<string, unknown> }>;
  buildQueue: typeof buildQueue;
  submitDecisionAnswer: typeof submitDecisionAnswer;
  transferOwnership: typeof transferOwnership;
}

function liveDeps(): TeamQueueRouteDeps {
  return {
    queueDeps: liveFactoryQueueDeps,
    admit: admitTeamRequest,
    answerDoor: (agentId, body, opts) => handlePostAgentAnswerQuestion(agentId, body, opts),
    buildQueue,
    submitDecisionAnswer,
    transferOwnership,
  };
}

let deps: TeamQueueRouteDeps = liveDeps();

/** Test-only: replace some doors; call with no argument to restore the live ones. */
export function _setTeamQueueRouteDepsForTests(overrides?: Partial<TeamQueueRouteDeps>): void {
  deps = { ...liveDeps(), ...(overrides ?? {}) };
}

function answer(body: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return jsonResponse(body, { status, headers: NO_STORE });
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type AnswerBody = { agentId: string; decisionId: string; ownerRevision: number; answers: string[] };

function parseAnswerBody(body: Record<string, unknown> | null): AnswerBody | null {
  if (body === null) return null;
  const { agentId, decisionId, ownerRevision, answers } = body;
  if (!nonEmptyString(agentId) || !nonEmptyString(decisionId) || !isRevision(ownerRevision)) return null;
  if (!Array.isArray(answers) || answers.length === 0 || !answers.every((item) => typeof item === 'string' && item.trim() !== '')) return null;
  return { agentId, decisionId, ownerRevision, answers: answers as string[] };
}

function parseOwner(value: unknown): WorkOwner | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const owner = value as Record<string, unknown>;
  if (owner.kind === 'operator' && Object.keys(owner).length === 1) return { kind: 'operator' };
  if (owner.kind === 'member' && nonEmptyString(owner.userId) && Object.keys(owner).length === 2) return { kind: 'member', userId: owner.userId };
  return undefined;
}

const readBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(Effect.orElseSucceed(() => ''), Effect.map(parseJson));

const queueRoute = HttpRouter.add(
  'GET',
  '/api/team/projects/:projectKey/queue',
  httpHandler(
    Effect.gen(function* () {
      const queueDeps = deps.queueDeps();
      if (queueDeps.isPeer()) return answer(TEAM_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const projectKey = (yield* HttpRouter.params)['projectKey'] ?? '';
      const authorized = authorizeRequest(request, { kind: 'project', projectKey }, 'read');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision);
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.buildQueue(authorized.principal, projectKey, queueDeps));
      return answer(result.body, result.status);
    }),
  ),
);

const answerRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/issues/:issueId/answer',
  httpHandler(
    Effect.gen(function* () {
      const queueDeps = deps.queueDeps();
      if (queueDeps.isPeer()) return answer(TEAM_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const issueId = params['issueId'] ?? '';
      const body = parseAnswerBody(yield* readBody(request));
      if (body === null) {
        return answer({ error: 'body must be { agentId: string, decisionId: string, ownerRevision: integer >= 0, answers: non-empty string[] }' }, 400);
      }
      const authorized = authorizeRequest(request, { kind: 'agent', projectKey, agentId: body.agentId }, 'act');
      if ('refused' in authorized) return authorized.refused;
      const { principal, decision } = authorized;
      if (!decision.ok) {
        auditMemberRefusal(principal, request, projectKey, decision, { issueId, agentId: body.agentId });
        return refusalResponse(decision);
      }
      const requestPath = gatePathnameCased(request.url) ?? '';
      const ref = { projectKey, issueId: issueId.toUpperCase(), agentId: body.agentId, decisionId: body.decisionId };
      if (principal.kind === 'member') {
        const { kind: _, ...member } = principal;
        const audit = (line: Pick<TeamAuditEntry, 'outcome' | 'status' | 'reason'>) => queueDeps.appendTeamAudit({
          actor: { kind: 'member', userId: member.userId, login: member.login },
          action: 'queue.answer',
          method: request.method,
          path: requestPath,
          ...ref,
          tokenId: member.tokenId,
          ...line,
        }).catch((error: unknown) => console.error(`[team-queue] team audit write failed: ${error instanceof Error ? error.message : String(error)}`));
        // PAN-630 D-10: an answer is plain text; a slash command never reaches the composer router.
        if (body.answers.some((item) => item.trim().startsWith('/'))) {
          yield* Effect.promise(() => audit({ outcome: 'denied', status: 403, reason: 'composer-command' }));
          return answer({ error: 'team-forbidden', reason: 'composer-command' }, 403);
        }
        const kept = yield* Effect.promise(async () => {
          const checked = await checkDecisionAnswer(principal, ref, { ownerRevision: body.ownerRevision, requestPath, answerCount: body.answers.length }, queueDeps);
          if ('refused' in checked) return checked.refused;
          const questions = checked.questions.map(({ question, context }) => ({ question, ...(context === undefined ? {} : { context }) }));
          const owner = await queueDeps.hostLogin();
          const asked = { kind: 'answer', member, ...ref, requestPath, questions, answers: body.answers } as const;
          const reply = teamAdmissionAnswer(await deps.admit(asked, answerText(asked), owner), owner);
          await audit(reply.status < 400 ? { outcome: 'allowed', status: reply.status } : { outcome: 'denied', status: reply.status, reason: String(reply.body['code']) });
          return reply;
        });
        return answer(kept.body, kept.status);
      }
      const result = yield* Effect.promise(() => deps.submitDecisionAnswer(
        principal,
        ref,
        {
          ownerRevision: body.ownerRevision,
          requestPath,
          answerCount: body.answers.length,
          deliver: () => deps.answerDoor(body.agentId, { answers: body.answers, toolUseId: body.decisionId }, { exactToolUseId: true }),
        },
        queueDeps,
      ));
      return answer(result.body, result.status);
    }),
  ),
);

const ownerRoute = HttpRouter.add(
  'POST',
  '/api/team/projects/:projectKey/issues/:issueId/owner',
  httpHandler(
    Effect.gen(function* () {
      const queueDeps = deps.queueDeps();
      if (queueDeps.isPeer()) return answer(TEAM_PRIMARY_ONLY_BODY, 503);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const guard = rejectUnsafeDashboardMutationRequest(request);
      if (guard) return guard;
      const params = yield* HttpRouter.params;
      const projectKey = params['projectKey'] ?? '';
      const issueId = params['issueId'] ?? '';
      const body = yield* readBody(request);
      const owner = parseOwner(body?.['owner']);
      const expectedRevision = body?.['expectedRevision'];
      if (body === null || !isRevision(expectedRevision) || owner === undefined) {
        return answer({ error: "body must be { expectedRevision: integer >= 0, owner: { kind: 'member', userId } | { kind: 'operator' } | null }" }, 400);
      }
      const authorized = authorizeRequest(request, { kind: 'issue', projectKey, issueId }, 'act');
      if ('refused' in authorized) return authorized.refused;
      if (!authorized.decision.ok) {
        auditMemberRefusal(authorized.principal, request, projectKey, authorized.decision, { issueId });
        return refusalResponse(authorized.decision);
      }
      const result = yield* Effect.promise(() => deps.transferOwnership(
        authorized.principal,
        { projectKey, issueId: issueId.toUpperCase() },
        { expectedRevision, owner, requestPath: gatePathnameCased(request.url) ?? '' },
        queueDeps,
      ));
      return answer(result.body, result.status);
    }),
  ),
);

export const teamQueueRouteLayer = Layer.mergeAll(queueRoute, answerRoute, ownerRoute);
