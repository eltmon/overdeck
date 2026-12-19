import type { FeedIssueRow } from '@overdeck/contracts';
import { FeedRow, StageBadge } from './FeedRow';
import { IssueTimeline } from './IssueTimeline';
import { useIssueTitle } from './useIssueTitle';

/** FR-4: one issue, its stage, and the sentence of its newest stage fact. */
export function IssueFeedRow({ row, now }: { row: FeedIssueRow; now: Date }) {
  const title = useIssueTitle(row.issueId, row.title);
  return (
    <FeedRow
      testId={`feed-row-${row.issueId}`}
      id={row.issueId}
      title={title ?? row.summary}
      badge={<StageBadge stage={row.stage} />}
      at={row.at}
      now={now}
      summary={title ? row.summary : undefined}
    >
      <IssueTimeline issueId={row.issueId} now={now} link={row.link} />
    </FeedRow>
  );
}
