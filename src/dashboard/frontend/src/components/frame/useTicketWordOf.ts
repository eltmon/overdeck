/** The word beside the dot of a ticket workspace (PAN-8028), for a list of them. */
import { ISSUE_WORDS } from '@overdeck/contracts';
import { derivedForIssue } from '../../lib/pipeline-state';
import { useDashboardStore } from '../../lib/store';
import { useWordsOf } from '../issue-times/useWordsOf';
import { ticketWorkspaceSummary } from './ticketWorkspaces';
import type { WorkspaceRegistryRow } from './workspaceRows';

export type TicketWordOf = (row: WorkspaceRegistryRow) => string;

export function useTicketWordOf(): TicketWordOf {
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const wordsOf = useWordsOf();
  return (row) => {
    const { needsYou, unknown } = ticketWorkspaceSummary(row).signal;
    const issueId = row.issueId ?? '';
    const inStore = derivedForIssue(derivedById, { identifier: issueId }) !== undefined;
    // The registry row knows of an open question before the store has the issue.
    if (needsYou && !inStore) return ISSUE_WORDS.needsYou;
    // A state that rests on no tracker answer says nothing of the issue.
    if (unknown && (row.pipeline || !inStore)) return 'Status unknown';
    return wordsOf(issueId, row.pipeline?.state).text;
  };
}
