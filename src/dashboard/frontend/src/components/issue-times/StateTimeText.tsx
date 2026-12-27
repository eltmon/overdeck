import { formatSpan, NOT_KNOWN, type StateTime } from '../../lib/issueTimes';

/** FR-4 of PAN-7616: a time far above the usual one. The Ledger theme has one weight, so there the text color alone shows it. */
export const SLOW_TIME = 'text-foreground [font-weight:var(--thread-strong-weight,500)]';

/** How long an issue is in its state. */
export function StateTimeText({ time }: { time: StateTime }) {
  return (
    <span
      data-testid="issue-state-time"
      className={time.slow ? SLOW_TIME : undefined}
      title={time.slow ? 'Time in this state. More than twice the usual time.' : 'Time in this state'}
    >
      {time.ms === null ? NOT_KNOWN : formatSpan(time.ms)}
    </span>
  );
}
