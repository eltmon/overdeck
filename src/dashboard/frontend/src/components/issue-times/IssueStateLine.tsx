/**
 * IssueStateLine — an issue row's line of words and times (PAN-7616): what the
 * issue waits for, how long it is in this state, and how long it is open. When
 * the words and the times do not fit on one line, the times go to the next one.
 * Words that need more than a whole line are cut, a time never is. A time that
 * nobody knows is left out (PAN-7647).
 *
 * It reads the clock itself, so that a tick renders this line and not the row.
 */
import type { ReactNode } from 'react';
import type { IssueState } from '@overdeck/contracts';
import type { IssueStateWordsInput } from '../../lib/issueStateWords';
import type { Opened } from '../../lib/issueTimes';
import styles from './issueTimes.module.css';
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';

export interface IssueStateLineProps {
  issueId: string;
  /** From `useStandingOf`, called once in the list. Null on the phone, which does not name the conversation. */
  standing: IssueStateWordsInput['standing'];
  /** The state in the list that shows the row, while the store has none. */
  state?: IssueState;
  /** The row of that list, for the open time while the store has no such issue. */
  opened?: Opened;
  /** More words after the state, such as the model. They get the room that is left. */
  extra?: readonly string[];
  /** What stands before the words, such as the issue ID. */
  lead?: ReactNode;
  className?: string;
}

export function IssueStateLine({ issueId, standing, state, opened, extra = [], lead, className = '' }: IssueStateLineProps) {
  const { words, time, open } = useIssueTimes(issueId, standing, null, state, opened);
  return (
    <span data-component="issue-state-line" className={`block min-w-0 text-muted-foreground ${className}`}>
      <span className={styles.clip}>
        <span className={styles.line}>
          <span className={`${styles.group} flex min-w-0 max-w-full items-baseline gap-x-1.5`}>
            {lead}
            <span data-testid="issue-state-words" className="min-w-0 truncate">
              <span className={words.needsYou ? 'text-state-needs-you' : undefined} title={words.title ?? words.text}>
                {words.text}
              </span>
            </span>
          </span>
          {extra.length > 0 && (
            <span data-testid="issue-state-extra" title={extra.join(' · ')} className={`${styles.group} ${styles.dotted} min-w-0 max-w-max flex-[1_1_0] truncate`}>
              {extra.join(' · ')}
            </span>
          )}
          {(time || open !== null) && (
            <span className={`${styles.group} ${time ? '' : styles.dotted} flex max-w-full shrink-0 flex-wrap gap-x-1.5 whitespace-nowrap tabular-nums`}>
              {time && <StateTimeText time={time} />}
              {open !== null && <span data-testid="issue-open-time">{open}</span>}
            </span>
          )}
        </span>
      </span>
    </span>
  );
}
