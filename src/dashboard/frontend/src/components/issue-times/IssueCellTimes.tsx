/** The two times of an issue as single cells of a table (PAN-7616). They read the clock, so that a tick renders them and not the table. */
import { stateTime, type Opened } from '../../lib/issueTimes';
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';

/** How long the issue is in its state; nothing when it is in no step, or nobody knows since when. `since`: the moment of the row's own words. */
export function IssueStateTime({ issueId, since }: { issueId: string; since?: number | null }) {
  const { derived, now, closed } = useIssueTimes(issueId, null);
  const time = closed ? undefined : stateTime(derived, now, since);
  return time ? <StateTimeText time={time} /> : null;
}

/** How long the issue is open; nothing when nobody knows it. `opened`: the row of the list, while the store has no such issue. */
export function IssueOpenTime({ issueId, opened }: { issueId: string; opened?: Opened }) {
  const { openTime } = useIssueTimes(issueId, null, null, undefined, opened);
  return openTime === null ? null : <span data-testid="issue-open-time">{openTime}</span>;
}
