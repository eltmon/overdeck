/**
 * PAN-8026 — an answer to an agent of this issue was given, and the state does not know it yet. Until the new state
 * arrives, the band says so instead of "Work waits until you answer."
 */
import { useState } from 'react';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { usePendingInputSubjects } from '../../lib/useDecisions';

export function useSentAnswer(issueId: string, { cardShown, stateAsks, otherAgentWaits }: {
  /** A card on the band shows what an agent asks. */
  cardShown: boolean;
  /** The state of the issue says that an agent waits for an answer. */
  stateAsks: boolean;
  /** An agent, not one of these, still waits or has stopped. */
  otherAgentWaits: (answeredIds: readonly string[]) => boolean;
}): 'sending' | 'sent' | null {
  const { answeredToolUseIds, resolvedPlanToolUseIds, answersOnTheWay } = useAskUserQuestionUiStore();
  const subjects = usePendingInputSubjects().filter((subject) => subject.issueId?.toUpperCase() === issueId.toUpperCase());
  const answered = subjects.flatMap(({ agentId, pendingAskUserQuestion, pendingProposedPlan }) => {
    const question = pendingAskUserQuestion?.toolUseId;
    const plan = pendingProposedPlan?.toolUseId;
    const toolUseId = question && answeredToolUseIds.has(question) ? question : plan && resolvedPlanToolUseIds.has(plan) ? plan : undefined;
    return toolUseId ? [{ agentId, toolUseId }] : [];
  });

  // The agent drops its question before the state changes, so the band remembers that it had the card.
  const [asked, setAsked] = useState(false);
  const stillAsked = stateAsks && (asked || cardShown);
  if (stillAsked !== asked) setAsked(stillAsked);

  if (cardShown || otherAgentWaits(answered.map(({ agentId }) => agentId))) return null;
  if (answered.some(({ toolUseId }) => answersOnTheWay.has(toolUseId))) return 'sending';
  return answered.length > 0 || stillAsked ? 'sent' : null;
}
