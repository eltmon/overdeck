/**
 * IssueStateLine — an issue row's line of words and times (PAN-7616): what the
 * issue waits for, how long it is in this state, and how long it is open. When
 * room is short the words are cut, never a time; in a very narrow list the two
 * times go to a second line, and each to its own when they do not fit together.
 *
 * It reads the clock itself, so that a tick renders this line and not the row.
 */
import type { ReactNode } from 'react';
import type { IssueStateWordsInput } from '../../lib/issueStateWords';
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';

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
  const { words, time, open } = useIssueTimes(issueId, standing);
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
      <span className="flex max-w-full shrink-0 flex-wrap gap-x-1.5 whitespace-nowrap tabular-nums">
        {time && <StateTimeText time={time} />}
        <span data-testid="issue-open-time">{open}</span>
      </span>
    </span>
  );
}
