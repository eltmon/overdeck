/**
 * Answers an agent's channel permission request without an HTTP request (PAN-6602 WI-1).
 *
 * The respond route (`routes/agents/permissions.ts`) and the Slack asks call it. The caller says how to
 * look a request up: the route also finds a decision that was already made, so its repeat is delivered
 * again; a caller whose repeat must deliver nothing returns null there (D-6). The two resolution events
 * go through the event store, which the read model subscribes to, before the decision is delivered.
 */
import { deliverAgentPermissionDecision } from '../../../lib/agents.js';
import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { recordPermissionAnswer } from '../../../lib/permission-answer-record.js';
import { noteGivenAnswer } from '../../../lib/given-answers.js';
import { getEventStore } from '../event-store.js';
import {
  permissionResolutionVerb,
  processPermissionResponse,
  type ProcessPermissionResponseDeps,
  type ProcessPermissionResponseResult,
} from '../routes/agent-permissions.js';

export type ChannelPermissionLookups = Pick<ProcessPermissionResponseDeps, 'getPendingRequest' | 'getResolvedDecision'>;

export interface ChannelPermissionAnswer {
  readonly agentId: string;
  readonly requestId: string;
  readonly behavior: 'allow' | 'deny';
  /** PAN-7057: the refusal's `since`, when a person confirmed a late approval. */
  readonly confirmedSince?: unknown;
}

/** One row per request: the answer replaces the request, which takes it out of Needs you. */
export function permissionActivityId(requestId: string): string {
  return `permission-request:${requestId}`;
}

/** `via` is the path the answer came through, as the activity record shows it. */
export function answerChannelPermission(
  lookups: ChannelPermissionLookups,
  answer: ChannelPermissionAnswer,
  via: string,
): Promise<ProcessPermissionResponseResult> {
  return processPermissionResponse(
    {
      getPendingRequest: lookups.getPendingRequest,
      getResolvedDecision: lookups.getResolvedDecision,
      appendResolutionEvents: async (request, behavior) => {
        const store = getEventStore();
        const timestamp = new Date().toISOString();
        store.append({
          type: 'agent.permission_resolved',
          timestamp,
          payload: { requestId: request.requestId, agentId: request.agentId, issueId: request.issueId, behavior },
        } as never);
        store.append({
          type: 'agent.waiting_cleared',
          timestamp,
          payload: { agentId: request.agentId, clearedBy: 'tool_resumed' },
        } as never);
      },
      deliverDecision: deliverAgentPermissionDecision,
      emitResolvedActivity: (request, behavior) => {
        // PAN-7905: runs only after the delivery; a chat ask of this request names the verdict.
        noteGivenAnswer(request.agentId, request.requestId, { behavior });
        // PAN-7057: the answer's row carries no command; the same id takes the request out of Needs you.
        recordPermissionAnswer({
          subject: request.agentId,
          kind: 'agent',
          issueId: request.issueId,
          toolName: request.toolName,
          since: request.createdAt,
          answeredAt: new Date().toISOString(),
          answer: permissionResolutionVerb(behavior),
          via,
        }, (entry) => emitActivityEntry({
          ...entry,
          id: permissionActivityId(request.requestId),
          level: behavior === 'allow' ? 'success' : 'warn',
        }));
      },
    },
    answer,
  );
}
