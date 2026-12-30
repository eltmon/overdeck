import { FEED_STAGE_META, type FeedIssueRow } from '@overdeck/contracts';
import type { IssueStateWordsInput } from '../../lib/issueStateWords';
import { openIssueFromClick } from '../../lib/openIssue';
import { useIssueTimes } from '../issue-times/useIssueTimes';
import { FeedBadge, FeedRow } from './FeedRow';
import { IssueTimeline } from './IssueTimeline';
import { useIssueTitle } from './useIssueTitle';

/**
 * FR-4: one issue, the word for its state now, and the sentence of its newest stage fact. The stage gives
 * the tone. Its label stands only for an issue that the store has no state of (PAN-8028).
 */
export function IssueFeedRow({ row, now, standing }: { row: FeedIssueRow; now: Date; standing: IssueStateWordsInput['standing'] }) {
  const { derived, closed, words } = useIssueTimes(row.issueId, standing);
  const { label, signal } = FEED_STAGE_META[row.stage];
  const title = useIssueTitle(row.issueId, row.title);
  return (
    <FeedRow
      testId={`feed-row-${row.issueId}`}
      id={row.issueId}
      title={title ?? row.summary}
      badge={<FeedBadge label={derived || closed ? words.text : label} signal={signal} />}
      at={row.at}
      now={now}
      summary={title ? row.summary : undefined}
      onOpen={() => openIssueFromClick(row.issueId)}
    >
      <IssueTimeline issueId={row.issueId} now={now} link={row.link} />
    </FeedRow>
  );
}
