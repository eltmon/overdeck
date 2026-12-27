/** The two times of an issue as single cells of a table (PAN-7616). They read the clock, so that a tick renders them and not the table. */
import type { Opened } from '../../lib/issueTimes';
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';

/** How long the issue is in its state; nothing when it is in no step, or nobody knows since when. */
export function IssueStateTime({ issueId }: { issueId: string }) {
  const { time } = useIssueTimes(issueId);
  return time ? <StateTimeText time={time} /> : null;
}

/** How long the issue is open; nothing when nobody knows it. `opened`: the row of the list, while the store has no such issue. */
export function IssueOpenTime({ issueId, opened }: { issueId: string; opened?: Opened }) {
  const { openTime } = useIssueTimes(issueId, null, null, undefined, opened);
  return openTime === null ? null : <span data-testid="issue-open-time">{openTime}</span>;
}
