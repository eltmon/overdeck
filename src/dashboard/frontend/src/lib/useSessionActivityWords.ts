/** Reads the store for `sessionActivityWords`. No query, endpoint or polling of its own (PAN-7454). */
import type { SessionNode } from '@overdeck/contracts';
import { sessionActivityWords, type SessionActivityWords } from './sessionActivityWords';
import { useDashboardStore, useDerivedIssueState } from './store';
import { useConnectionBreak } from './useConnectionBreak';
import { useSessionNodeOutcome } from './useSessionOutcome';

export function useSessionActivityWords(node: SessionNode, issueId: string | null | undefined): SessionActivityWords {
  const outcome = useSessionNodeOutcome(node, issueId);
  const prReviewState = useDerivedIssueState(issueId ? issueId.toUpperCase() : issueId)?.pr?.reviewState;
  const activity = useDashboardStore((s) => s.agentRuntimeById[node.sessionId]?.activity);
  const connectionBreak = useConnectionBreak(node.sessionId);
  return sessionActivityWords(node, { outcome, prReviewState, activity, connectionBreak });
}
