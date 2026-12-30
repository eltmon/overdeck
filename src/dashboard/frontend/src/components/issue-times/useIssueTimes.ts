/** The words and the times of one issue, read against the shared clock (PAN-7616). Only a component that shows them calls it. */
import type { DerivedIssueState, IssueState } from '@overdeck/contracts';
import { issueStateWords, type IssueStateWords, type IssueStateWordsInput } from '../../lib/issueStateWords';
import { noStepTimes, openTime, openWords, stateTime, type Opened, type StateTime } from '../../lib/issueTimes';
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
  /** How long it is in this state; undefined when it is in no step, or nobody knows since when. */
  time: StateTime | undefined;
  /** False while nothing read the issue yet, so a card can tell "loading" from "not known". */
  hasRecord: boolean;
  /** "open 1d 4h"; null: not known. */
  open: string | null;
  /** The same without its verb, for a column of times. */
  openTime: string | null;
  /** What stands in place of the steps when there are no times. */
  noSteps: string;
}

/**
 * `standing`: who works on the issue. Null where the caller shows only times, and on the phone.
 * `record`: the issue as its own read gave it, for an issue that the dashboard's list does not hold.
 * `listedState`: what another list says of it, while the store has no derived state.
 * `opened`: the row of the list that shows it, for the open time while there is no such issue (PAN-7647).
 */
export function useIssueTimes(
  issueId: string, standing: IssueStateWordsInput['standing'], record?: Issue | null, listedState?: IssueState, opened?: Opened,
): IssueTimesModel {
  const now = useSharedTick().getTime();
  const known = useDerivedIssueState(issueId);
  const derived: DerivedIssueState | undefined = known ?? (listedState && { issueId, state: listedState });
  const listed = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, issueId));
  const issue = listed ?? record ?? undefined;
  const closed = derived?.state === 'closed' || (issue !== undefined && isClosedIssue(issue));
  const words = issueStateWords({ derived, issue, standing, now });
  const time = closed ? undefined : stateTime(derived, now, words.since);
  return {
    derived, now, closed,
    hasRecord: issue !== undefined,
    words,
    time: time?.ms === null ? undefined : time,
    open: openWords(issue ?? opened, closed, now),
    openTime: openTime(issue ?? opened, closed, now),
    noSteps: noStepTimes(issue, closed, now),
  };
}
