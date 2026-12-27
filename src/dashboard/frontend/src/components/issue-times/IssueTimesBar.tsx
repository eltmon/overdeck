/** IssueTimesBar — one segment for each stay in a step, oldest first, as wide as it took long (PAN-7616). */
import type { DerivedIssueTimes, IssueStep, IssueStepSpan } from '@overdeck/contracts';
import { formatSpan, NOT_KNOWN, STEP_NAMES, WORK_STEPS, type StepRow } from '../../lib/issueTimes';
import styles from './issueTimes.module.css';

/** The time of a step in words. */
export function stepTimeText(row: StepRow): string {
  return row.kind === 'time' ? formatSpan(row.ms) : row.kind === 'not-yet' ? 'not yet' : row.kind === 'none' ? 'none' : NOT_KNOWN;
}

export function stepName(row: StepRow): string {
  return `${STEP_NAMES[row.step]}${row.present ? ' (now)' : ''}`;
}

export function IssueTimesBar({ times, rows, now, live, pointed = null }: {
  times: DerivedIssueTimes;
  rows: readonly StepRow[];
  now: number;
  /** An agent works on the issue. */
  live: boolean;
  /** The step whose segments are outlined. */
  pointed?: IssueStep | null;
}) {
  const label = rows.filter((row) => row.kind === 'time' || row.present).map((row) => `${stepName(row)} ${stepTimeText(row)}`).join(', ');
  const toneOf = (span: IssueStepSpan) => (span.to === undefined ? (live ? 'live' : 'present') : WORK_STEPS.has(span.step) ? 'work' : 'wait');
  return (
    <div data-testid="issue-times-bar" role="img" aria-label={`Time in each step: ${label}`} className={styles.bar}>
      {times.spans.map((span, index) => {
        const ms = span.from === null ? null : Math.max(0, (span.to ?? now) - span.from);
        const tone = toneOf(span);
        return (
          <span
            // A stay has no id, and the list only grows at its end.
            key={index}
            data-step={span.step}
            data-tone={tone}
            title={`${STEP_NAMES[span.step]}: ${ms === null ? NOT_KNOWN : formatSpan(ms)}`}
            className={`${styles.segment} ${styles[tone]} ${pointed === span.step ? styles.pointed : ''}`}
            style={{ flexGrow: ms ?? 0 }}
          />
        );
      })}
    </div>
  );
}
