/**
 * The issue-link door (PAN-6985): sets or clears `conversations.issue_id` on
 * an existing row, so a conversation that worked a ticket from elsewhere can
 * be gathered into that ticket's Conversation tab after the fact.
 *
 * Refusal order (D-6): unknown name -> 404; a write refusal (vault copy,
 * released row) -> 409 with that body as is; a lane row -> 409
 * `lane-conversation`; a pipeline agent row (name prefix or live agent
 * state) -> 409 `pipeline-conversation`; a malformed body or ticket key ->
 * 400. A same-value link (case-insensitive; null equals null) -> 200 with no
 * write and no event (D-8).
 *
 * D-7: the stored form is the trimmed key in upper case. D-9: a changed link
 * emits `conversation.issue-linked` through `getEventStore().emitOnly`
 * inside try/catch, because the event store throws before
 * `initEventStore()` (CLI and test contexts).
 */
import { getEventStore } from '../../dashboard/server/event-store.js';
import { getAgentState } from '../agents/agent-state-read.js';
import { parseIssueId } from '../issue-id.js';
import { conversationWriteRefusalBody } from './conversation-release.js';
import { getConversationByName, setConversationIssueId, type LegacyConversation } from './conversations.js';

export type IssueLinkResult =
  | { status: 200; body: LegacyConversation }
  | { status: 400 | 404 | 409; body: { error: string; code?: string; releasedTo?: string } };

const PIPELINE_AGENT_NAME = /^(agent|planning|specialist|strike|inspect)-/;

export function linkConversationIssue(
  name: string,
  body: Record<string, unknown>,
  deps: { invalidateListEnrichmentCache?: () => void; hasAgentState?: (name: string) => boolean } = {},
): IssueLinkResult {
  const conv = getConversationByName(name);
  if (!conv) return { status: 404, body: { error: 'Conversation not found' } };

  const refusal = conversationWriteRefusalBody(conv);
  if (refusal) return { status: 409, body: refusal };

  if (conv.laneRole !== null) {
    return {
      status: 409,
      body: {
        error: 'A lane belongs to the conversation that launched it; link that conversation instead',
        code: 'lane-conversation',
      },
    };
  }

  const hasAgentState = deps.hasAgentState ?? ((agentName: string) => getAgentState(agentName) !== null);
  if (PIPELINE_AGENT_NAME.test(conv.name) || hasAgentState(conv.name)) {
    return {
      status: 409,
      body: {
        error: 'The pipeline links its own agent conversations to their issue',
        code: 'pipeline-conversation',
      },
    };
  }

  if (!Object.hasOwn(body, 'issueId') || (typeof body.issueId !== 'string' && body.issueId !== null)) {
    return { status: 400, body: { error: 'issueId must be a ticket key or null' } };
  }

  let next: string | null;
  if (body.issueId === null) {
    next = null;
  } else {
    const trimmed = body.issueId.trim();
    if (parseIssueId(trimmed) === null) {
      return { status: 400, body: { error: `Invalid ticket key: ${trimmed}` } };
    }
    next = trimmed.toUpperCase();
  }

  if ((conv.issueId?.toUpperCase() ?? null) === next) {
    return { status: 200, body: conv };
  }

  setConversationIssueId(name, next);
  deps.invalidateListEnrichmentCache?.();
  try {
    getEventStore().emitOnly({
      type: 'conversation.issue-linked',
      timestamp: new Date().toISOString(),
      payload: { conversationName: name, issueId: next },
    });
  } catch {
    // Event store is uninitialized in CLI/test contexts; the stored link is enough.
  }
  return { status: 200, body: getConversationByName(name) ?? conv };
}
