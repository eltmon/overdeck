/**
 * The Live view's sections over the live directory and the real-time store
 * facts (PAN-7871). The Agents page lists them and the cards of Work →
 * Analytics count them, so a card's number is the number of rows it opens.
 */
import type { DirectoryEntry } from '@overdeck/contracts';

import { useDashboardStore } from '../../../lib/store';
import { useConnectionBreaks } from '../../../lib/useConnectionBreak';
import { useSharedTick } from '../../../lib/useSharedTick';
import { useWordsOf } from '../../issue-times/useWordsOf';
import { useAgentDirectory } from '../directory/useAgentDirectory';
import { buildLiveSections, type LiveFacts, type LiveSections } from './live-model';

const NO_ENTRIES: readonly DirectoryEntry[] = [];

export function useLiveAgentSections(): { sections: LiveSections; entries: readonly DirectoryEntry[]; isLoading: boolean; isError: boolean } {
  const { data, isLoading, isError } = useAgentDirectory('live');
  const derivedByIssue = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const agentsById = useDashboardStore((state) => state.agentsById);
  const runtimeById = useDashboardStore((state) => state.agentRuntimeById);
  const breaks = useConnectionBreaks();
  const wordsOf = useWordsOf();
  const now = useSharedTick();
  const entries = data?.entries ?? NO_ENTRIES;
  const sections = buildLiveSections(entries, (entry): LiveFacts => {
    const agent = agentsById[entry.id];
    const runtime = runtimeById?.[entry.runtimeId ?? entry.id];
    const derived = entry.issueId ? derivedByIssue[entry.issueId] : undefined;
    return {
      derived,
      words: derived && wordsOf(derived.issueId).text,
      pendingInputKinds: agent?.pendingInputKinds,
      approvalWaitingSince: agent?.approvalWaitingSince,
      pendingQuestionPrompt: agent?.pendingQuestionPrompt ?? null,
      connectionBreak: breaks.get(entry.runtimeId ?? entry.id), // by terminal session
      runtime: runtime
        ? {
            activity: runtime.activity,
            currentTool: runtime.currentTool,
            currentToolDescription: runtime.currentToolDescription,
            lastActivity: runtime.lastActivity,
          }
        : undefined,
    };
  }, now);
  return { sections, entries, isLoading, isError };
}
