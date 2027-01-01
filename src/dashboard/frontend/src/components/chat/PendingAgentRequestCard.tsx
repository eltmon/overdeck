/**
 * The pinned agent-request card at the top of an owner's chrome (PAN-5541
 * WI-6/WI-6b, D6/D7).
 *
 * A pending `request_secret` or `link_machine` parks the owning conversation
 * or agent until the operator answers. Rather than make the operator hunt
 * for the Decisions panel, each owner's own surface renders the same
 * `AgentRequestCard` pinned at the top: `ConversationPanel` for a
 * conversation owner (both its conversation and terminal views), and
 * `DrawerAgentSession`/`SessionPanel` for an agent owner. Reusing
 * `usePendingAgentRequestDecisions`'s shared `['agent-requests']` query key
 * adds no new polling (NFR-2).
 *
 * PAN-8359: the owner's open questions from Codex's own tool are pinned below
 * them. Questions from `pan ask` are not: the Flywheel page lists those itself.
 */
import { agentRequestAskers } from '@overdeck/contracts';
import { AgentRequestCard } from '../AgentRequestCard';
import { AgentQuestionCard } from '../needsYou/AgentQuestionCard';
import { useAgentQuestionFeed } from '../../lib/agentQuestions';
import type { Decision } from '../../lib/useDecisions';
import { usePendingAgentRequestDecisions } from '../../lib/useDecisions';

export type AgentRequestOwner = { kind: 'conversation'; name: string } | { kind: 'agent'; id: string };

/** D7: a conversation owner matches by exact name; an agent owner matches by case-insensitive id. */
function isOwner(owner: AgentRequestOwner, kind: 'agent' | 'conversation', id: string): boolean {
  return owner.kind === 'conversation'
    ? kind === 'conversation' && id === owner.name
    : kind === 'agent' && id.toLowerCase() === owner.id.toLowerCase();
}

/**
 * PAN-7797: one entry can hold the sign-ins of several agents, so each of them owns it.
 */
export function isOwnedBy(request: NonNullable<Decision['agentRequest']>, owner: AgentRequestOwner): boolean {
  return agentRequestAskers(request).some((asker) => isOwner(owner, asker.agentKind, asker.agentId));
}

export function PendingAgentRequestCards({ owner }: { owner: AgentRequestOwner }) {
  const { decisions } = usePendingAgentRequestDecisions();
  const owned = decisions.filter((decision) => decision.agentRequest && isOwnedBy(decision.agentRequest, owner));
  const questions = useAgentQuestionFeed().questions.filter((q) => q.source === 'codex' && isOwner(owner, q.askerKind, q.askerId));
  return (
    <>
      {owned.length > 0 ? (
        <div data-testid="pinned-agent-requests">
          {owned.map((decision) => (
            <AgentRequestCard key={decision.id} decision={decision} />
          ))}
        </div>
      ) : null}
      {questions.length > 0 ? (
        // Several long questions must leave room for the conversation they are about.
        <div data-testid="pinned-agent-questions" className="max-h-[45vh] shrink-0 space-y-2 overflow-y-auto border-b border-border px-3 py-2">
          {questions.map((question) => <AgentQuestionCard key={question.id} question={question} startOpen />)}
        </div>
      ) : null}
    </>
  );
}
