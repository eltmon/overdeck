import { formatSpan, type StateTime } from '../../lib/issueTimes';

/** FR-4 of PAN-7616: a time far above the usual one. The Ledger theme has one weight, so there the text color alone shows it. */
export const SLOW_TIME = 'text-foreground [font-weight:var(--thread-strong-weight,500)]';

/** How long an issue is in its state; nothing when nobody knows it (PAN-7647). */
export function StateTimeText({ time }: { time: StateTime }) {
  if (time.ms === null) return null;
  return (
    <span
      data-testid="issue-state-time"
      className={time.slow ? SLOW_TIME : undefined}
      title={time.slow ? 'Time in this state. More than twice the usual time.' : 'Time in this state'}
    >
      {formatSpan(time.ms)}
    </span>
  );
}
