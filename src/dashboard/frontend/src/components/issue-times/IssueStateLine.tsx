/**
 * IssueStateLine — an issue row's line of words and times (PAN-7616): what the
 * issue waits for, how long it is in this state, and how long it is open. When
 * room is short the words are cut, never a time; in a very narrow list the two
 * times go to a second line together.
 *
 * It reads the clock itself, so that a tick renders this line and not the row.
 * It uses the 5 s tick that the app shell keeps running anyway.
 */
import type { ReactNode } from 'react';
import { issueStateWords, type IssueStateWordsInput } from '../../lib/issueStateWords';
import { formatSpan, NOT_KNOWN, openWords, stateTime } from '../../lib/issueTimes';
import { isClosedIssue } from '../../lib/pipeline-state';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';

/** FR-4: a time far above the usual one. The Ledger theme has one weight, so there the text color alone shows it. */
export const SLOW_TIME = 'text-foreground [font-weight:var(--thread-strong-weight,500)]';

export interface IssueStateLineProps {
  issueId: string;
  standing?: IssueStateWordsInput['standing'];
  /** Somebody asks the operator something: the line starts with that, and the state is its hover text. */
  needsYou?: boolean;
  /** More words after the state, such as the model. They are cut first. */
  extra?: readonly string[];
  /** What stands before the words, such as the issue ID. */
  lead?: ReactNode;
  className?: string;
}

export function IssueStateLine({ issueId, standing, needsYou = false, extra = [], lead, className = '' }: IssueStateLineProps) {
  const now = useSharedTick().getTime();
  const derived = useDerivedIssueState(issueId);
  const issue = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, issueId));
  const words = issueStateWords({ derived, issue, standing, now });
  const closed = derived?.state === 'closed' || (issue !== undefined && isClosedIssue(issue));
  const time = closed ? undefined : stateTime(derived, now);
  const amber = needsYou || words.needsYou === true;

  return (
    <span data-component="issue-state-line" className={`flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-muted-foreground ${className}`}>
      {lead}
      <span data-testid="issue-state-words" className="min-w-0 max-w-max flex-[1_1_4rem] truncate">
        <span className={amber ? 'text-state-needs-you' : undefined} title={needsYou ? words.text : words.title ?? words.text}>
          {needsYou ? 'Needs you' : words.text}
        </span>
        {extra.map((part) => <span key={part}><span aria-hidden> · </span>{part}</span>)}
      </span>
      <span className="flex shrink-0 gap-x-1.5 whitespace-nowrap tabular-nums">
        {time && (
          <span data-testid="issue-state-time" className={time.slow ? SLOW_TIME : undefined} title={time.slow ? 'Time in this state. More than twice the usual time.' : 'Time in this state'}>
            {time.ms === null ? NOT_KNOWN : formatSpan(time.ms)}
          </span>
        )}
        <span data-testid="issue-open-time">{openWords(issue, closed, now)}</span>
      </span>
    </span>
  );
}
