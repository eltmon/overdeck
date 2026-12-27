/** The two times of an issue as single cells of a table (PAN-7616). They read the clock, so that a tick renders them and not the table. */
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';

/** How long the issue is in its state; nothing when it is in no step. */
export function IssueStateTime({ issueId }: { issueId: string }) {
  const { time } = useIssueTimes(issueId);
  return time ? <StateTimeText time={time} /> : null;
}

/** How long the issue is open. */
export function IssueOpenTime({ issueId }: { issueId: string }) {
  return <span data-testid="issue-open-time">{useIssueTimes(issueId).openTime}</span>;
}
