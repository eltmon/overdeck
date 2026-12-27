/** IssueTimesTable — every step with its time, its finished rounds and the usual time of one round in this project (PAN-7616). */
import type { IssueStep } from '@overdeck/contracts';
import { formatSpan, type StepRow } from '../../lib/issueTimes';
import { stepName, stepTimeText } from './IssueTimesBar';
import { SLOW_TIME } from './StateTimeText';
import styles from './issueTimes.module.css';

export function IssueTimesTable({ rows, onPoint }: { rows: readonly StepRow[]; onPoint: (step: IssueStep | null) => void }) {
  return (
    <table data-testid="issue-times-table" className={styles.table} onMouseLeave={() => onPoint(null)}>
      <thead>
        <tr><th scope="col">Step</th><th scope="col">Time</th><th scope="col">Rounds</th><th scope="col">Usual for one round</th></tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.step} data-step={row.step} onMouseEnter={() => onPoint(row.step)}>
            <td className={row.kind === 'time' ? undefined : styles.quiet}>{stepName(row)}</td>
            <td
              className={`${styles.time} ${row.slow ? SLOW_TIME : row.kind === 'time' ? '' : styles.quiet}`}
              title={row.slow ? 'This round takes more than twice the usual time.' : undefined}
            >
              {stepTimeText(row)}
            </td>
            <td className={styles.quiet}>{row.rounds > 0 ? <>{row.rounds}<span className="sr-only">{row.rounds === 1 ? ' round' : ' rounds'}</span></> : ''}</td>
            <td className={styles.quiet}>{row.usualMs === undefined ? 'too few finished issues' : formatSpan(row.usualMs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
