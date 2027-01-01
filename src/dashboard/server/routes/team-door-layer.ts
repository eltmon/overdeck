/**
 * Registers the door of teams at the approval gate (PAN-7885). A start goes through the same spawn door as every other
 * one, which needs Effect services, and an approval runs outside that route: so this layer keeps the server's services.
 * Layers are built before the server listens, and so before the gate starts. A peer dashboard has no gate, and no door.
 */
import { Effect, Layer } from 'effect';

import { listActiveRecordsOfKind } from '../../../lib/access-tokens.js';
import { hostsMachineLinks } from '../../../lib/boot-gates.js';
import { decodeDoorResponse } from '../../../lib/overdeck/scheduled-message-delivery.js';
import { appendTeamAudit } from '../../../lib/teams/team-audit.js';
import { approvalGate } from '../services/approval-gate.js';
import { liveFactoryQueueDeps, submitDecisionAnswer } from '../services/factory-queue.js';
import { teamDoor } from '../services/team-door.js';
import { liveTeamAccessDeps } from '../team-access-live.js';
import { handleAgentMessage } from './agents/messaging.js';
import { handlePostAgentAnswerQuestion } from './agents/permissions.js';
import { spawnIssueAgentForRoute } from './agents/spawn-issue.js';

type StartServices = Effect.Services<ReturnType<typeof spawnIssueAgentForRoute>>;

export const teamDoorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!hostsMachineLinks()) return;
    const run = Effect.runPromiseWith(yield* Effect.context<StartServices>());
    const unregister = approvalGate.register(teamDoor({
      accessDeps: liveTeamAccessDeps,
      liveMemberRecords: () => listActiveRecordsOfKind('member').flatMap(({ memberUserId, orgId }) => (memberUserId && orgId ? [{ memberUserId, orgId }] : [])),
      start: async (issueId, startedBy) => decodeDoorResponse(await run(spawnIssueAgentForRoute({ body: { issueId }, internalRequest: false, startedBy }))),
      message: async (agentId, text, from) => decodeDoorResponse(await handleAgentMessage(agentId, text, undefined, { from, authorizeComposerCommand: () => false })),
      // The revision that the member saw is from before the wait. Another owner still refuses the answer.
      answer: ({ member, projectKey, issueId, agentId, decisionId, requestPath }, answers, answeredBy) => submitDecisionAnswer(
        { kind: 'member', ...member },
        { projectKey, issueId, agentId, decisionId },
        {
          ownerRevision: null,
          requestPath,
          answerCount: answers.length,
          deliver: () => handlePostAgentAnswerQuestion(agentId, { answers, toolUseId: decisionId }, { exactToolUseId: true, answeredBy }),
        },
        liveFactoryQueueDeps(),
      ),
      appendTeamAudit,
    }));
    yield* Effect.addFinalizer(() => Effect.sync(unregister));
  }),
);
