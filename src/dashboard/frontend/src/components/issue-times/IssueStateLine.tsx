/**
 * IssueStateLine — an issue row's line of words and times (PAN-7616): what the
 * issue waits for, how long it is in this state, and how long it is open. When
 * the words and the times do not fit on one line, the times go to the next one.
 * Words that need more than a whole line are cut, a time never is. A time that
 * nobody knows is left out (PAN-7647). The extra words stand only in the room
 * that the whole state leaves (PAN-8276).
 *
 * While data is read (`reading`), the line keeps the number of lines it was
 * first shown with (PAN-8276): with one line, words that come later are cut, and
 * the full words are in the hover text. See `useKeptLines`.
 *
 * It reads the clock itself, so that a tick renders this line and not the row.
 */
import { useRef, type ReactNode } from 'react';
import type { IssueState } from '@overdeck/contracts';
import type { IssueStateWordsInput } from '../../lib/issueStateWords';
import type { Opened } from '../../lib/issueTimes';
import styles from './issueTimes.module.css';
import { StateTimeText } from './StateTimeText';
import { useIssueTimes } from './useIssueTimes';
import { useKeptLines } from './useKeptLines';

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
  /** True while data that can change the words is read. Absent: the line is never held. */
  reading?: boolean;
}

export function IssueStateLine({ issueId, standing, state, opened, extra = [], lead, className = '', reading = false }: IssueStateLineProps) {
  const { words, time, open } = useIssueTimes(issueId, standing, null, state, opened);
  const ref = useRef<HTMLSpanElement>(null);
  useKeptLines(ref, reading, words.text);
  return (
    <span ref={ref} data-component="issue-state-line" className={`block min-w-0 text-muted-foreground ${className}`}>
      <span className={styles.clip}>
        <span className={styles.line}>
          <span className={`${styles.group} ${styles.first} flex min-w-0 max-w-full items-baseline gap-x-1.5`}>
            {lead}
            <span data-testid="issue-state-words" className="min-w-0 truncate">
              <span className={words.needsYou ? 'text-state-needs-you' : undefined} title={words.title ?? words.text}>
                {words.text}
              </span>
            </span>
          </span>
          {extra.length > 0 && (
            <span data-testid="issue-state-extra" title={extra.join(' · ')} className={`${styles.extra} min-w-0 max-w-max flex-[1_1_0]`}>
              <span className={`${styles.group} ${styles.dotted} ${styles.extraWords} truncate`}>{extra.join(' · ')}</span>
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
