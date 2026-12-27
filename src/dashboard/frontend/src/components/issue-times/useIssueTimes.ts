/** The words and the times of one issue, read against the shared clock (PAN-7616). Only a component that shows them calls it. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { issueStateWords, type IssueStateWords, type IssueStateWordsInput } from '../../lib/issueStateWords';
import { openTime, openWords, stateTime, type StateTime } from '../../lib/issueTimes';
import { isClosedIssue } from '../../lib/pipeline-state';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import type { Issue } from '../../types';

export interface IssueTimesModel {
  derived: DerivedIssueState | undefined;
  now: number;
  closed: boolean;
  words: IssueStateWords;
  /** How long it is in this state; undefined when it is in no step. */
  time: StateTime | undefined;
  /** "open 1d 4h". */
  open: string;
  /** The same without its verb, for a column of times. */
  openTime: string;
}

/** `record`: the issue as its own read gave it, for an issue that the dashboard's list does not hold. */
export function useIssueTimes(issueId: string, standing?: IssueStateWordsInput['standing'], record?: Issue | null): IssueTimesModel {
  const now = useSharedTick().getTime();
  const derived = useDerivedIssueState(issueId);
  const listed = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, issueId));
  const issue = listed ?? record ?? undefined;
  const closed = derived?.state === 'closed' || (issue !== undefined && isClosedIssue(issue));
  return {
    derived, now, closed,
    words: issueStateWords({ derived, issue, standing, now }),
    time: closed ? undefined : stateTime(derived, now),
    open: openWords(issue, closed, now),
    openTime: openTime(issue, closed, now),
  };
}
