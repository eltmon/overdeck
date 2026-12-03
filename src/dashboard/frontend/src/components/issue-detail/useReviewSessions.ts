/**
 * The issue's review sessions as the server reports them (PAN-5939): the
 * review parent and the convoy reviewer lanes of the CURRENT review run.
 *
 * The server (`buildReviewerNodes` in `reviewer-tree.ts`) returns no lanes for
 * a quick run and drops lanes left over from an earlier convoy run. It decides
 * from the run ids in the agents' state.json, which the browser never
 * receives. So specialist chips come from here, never from agent ids: an
 * `agent-<issue>-review-<role>` record can be a leftover from an earlier run.
 * While the activity read is loading this is empty, so no chips show.
 */
import { useMemo } from 'react';
import type { SessionNode } from '@overdeck/contracts';
import { useActivityQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { toSessionNode } from '../issue-view/useIssueView';

export function useReviewSessions(issueId: string): SessionNode[] {
  const { data } = useActivityQuery(issueId);
  return useMemo(
    () => (data?.sections ?? [])
      .filter((section) => section.type === 'review' || section.type === 'reviewer')
      .map(toSessionNode),
    [data],
  );
}
