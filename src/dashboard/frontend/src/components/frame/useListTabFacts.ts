/**
 * useListTabFacts — the count and the dot of the left column's two lists
 * (PAN-7480 D-8, D-9). Reads the queries the lists themselves keep fresh; it
 * asks for nothing.
 */

import { useQuery } from '@tanstack/react-query';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { useIssueListFacts } from '../../lib/issueListFacts';
import { useProjectLists, type LeftList } from '../../lib/leftLists';
import { stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useDashboardStore } from '../../lib/store';
import { useConversationPendingInputRows, usePendingAgentRequestDecisions, withPendingAgentRequests, withPendingPaneChoices } from '../../lib/useDecisions';
import { useUsageLimitHoldIndex } from '../../lib/useUsageLimitHoldEntry';
import { useNow } from '../../hooks/useNow';
import type { Conversation } from '../CommandDeck/ConversationList';
import { splitTreeByOrigin } from '../CommandDeck/conversation-origin';
import { buildConversationTree, sameGroupLinks, type ConversationTreeNode } from '../CommandDeck/conversation-tree';
import { groupNeedsYou, sectionOf } from '../CommandDeck/conversation-triage';
import { resolveConversationStatus } from '../CommandDeck/conversationStatus';
import { conversationProjectRef } from '../CommandDeck/projectsData';
import type { ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode';
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { useProjectScope } from './deck/useProjectScope';

export interface ListTabFacts {
  /** Null: nothing to count. `–`: the project is not read yet. */
  count: number | '–' | null;
  needsYou: number;
  working: number;
}

/** PAN-7795: no dot until every source has answered; a blue one would say that nobody is needed. */
const NO_DOT = { needsYou: 0, working: 0 };

const NO_FEATURES: ProjectFeature[] = [];
const NO_PROJECTS: RegisteredProject[] = [];

/** The groups the Started-by filter lets through, built as the conversation list builds them. */
export function useShownConversations(selectedProject: string | null): ConversationTreeNode<Conversation>[] {
  const { conversations, projectConvs } = useProjectScope(selectedProject, undefined, { poll: false });
  const { origin } = useProjectLists(selectedProject).conversations;
  const selected = useCommandDeckSelection((s) => s.selectedConversation);
  const { data: registered = NO_PROJECTS } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const { decisions } = usePendingAgentRequestDecisions();
  const pendingInput = useConversationPendingInputRows();
  const all = selectedProject === ALL_PROJECTS_KEY;
  const rows = withPendingPaneChoices(withPendingAgentRequests(all ? conversations : projectConvs, decisions), pendingInput);
  // PAN-6990: in All projects a link between two projects is cut, as in the list.
  const keepLink = all ? sameGroupLinks((conv: Conversation) => conversationProjectRef(conv, registered).key) : undefined;
  return splitTreeByOrigin(buildConversationTree(rows, keepLink), origin, selected).shown;
}

export function useConversationTabFacts(selectedProject: string | null): ListTabFacts {
  const shown = useShownConversations(selectedProject);
  const now = useNow(30_000).getTime();
  const awaitingPermission = useDashboardStore((state) => state.conversationsAwaitingPermissionByName);
  const compacting = useDashboardStore((state) => state.conversationsCompactingByName);
  const held = useUsageLimitHoldIndex();
  const reading = stillReading(useNeedsYouGaps());
  const listed = shown.filter((node) => ['needsYou', 'inbox'].includes(sectionOf(node, now)));
  const kinds = listed.map((node) => [node, ...node.descendants].map(({ conv }) => resolveConversationStatus({
    ...conv,
    isAwaitingPermission: awaitingPermission?.[conv.name] ?? false,
    isCompacting: compacting?.[conv.name] ?? false,
    usageLimited: held.has(conv.tmuxSession ?? ''),
    offlineLinked: false, // decides only between rows that neither work nor need anyone
    nowMs: now,
  }).kind));
  const count = selectedProject === null ? null : listed.length;
  if (reading) return { count, ...NO_DOT };
  return {
    count,
    needsYou: listed.filter((node, index) => groupNeedsYou(node) || kinds[index]!.includes('needs-you')).length,
    working: kinds.filter((group) => group.includes('live')).length,
  };
}

export function useIssueTabFacts(selectedProject: string | null): ListTabFacts {
  const { selectedProjectData, visibleFeatures } = useProjectScope(selectedProject, undefined, { poll: false });
  const facts = useIssueListFacts(selectedProjectData ? visibleFeatures : NO_FEATURES);
  const reading = stillReading(useNeedsYouGaps());
  // PAN-7251: no zero while the list may miss issues.
  const unread = facts.length === 0 && selectedProjectData?.scan !== undefined && !selectedProjectData.keptAt;
  const count = !selectedProjectData ? null : unread ? '–' : facts.length;
  if (reading) return { count, ...NO_DOT };
  return {
    count,
    needsYou: facts.filter((fact) => fact.needsYou).length,
    working: facts.filter((fact) => fact.working).length,
  };
}

const LABELS: Record<LeftList, string> = { conversations: 'Conversations', issues: 'Issues' };

/** "Issues, 14, 1 needs you, 3 working". */
export function listTabName(list: LeftList, { count, needsYou, working }: ListTabFacts): string {
  return [
    LABELS[list],
    typeof count === 'number' ? String(count) : null,
    needsYou > 0 ? `${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you` : null,
    working > 0 ? `${working} working` : null,
  ].filter(Boolean).join(', ');
}
