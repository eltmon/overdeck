/**
 * The Usage page's Budget reservations section (PAN-7866): what workers and
 * specialists reserved under a hard budget, open or settled in the last day.
 * Reserved is an estimate and recorded is cost, so they are separate columns and
 * are never added. Absent without reservations, and for a viewer who may not
 * read them.
 */
import type { BudgetReservationRow } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';

import { BUDGET_RESERVATIONS_QUERY_KEY, fetchBudgetReservations } from '../../../lib/budgetHolds';
import { navigateToIssue } from '../../AgentPillPopoverRow';
import { Money } from '../../shared/Money';

const REFRESH_MS = 60_000;
const WHEN = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
/** Cells a narrow page leaves out, so that the agent and both amounts stay readable. */
const WIDE = 'hidden @[768px]/usage:block';
const ROW = 'flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5 text-sm @[768px]/usage:flex-nowrap';
const AGENT = 'min-w-0 basis-full truncate @[768px]/usage:basis-0 @[768px]/usage:flex-1';

const AGENT_STATE = { running: 'Running', stopped: 'Stopped', unknown: 'State unknown' } as const;

const SETTLED: Record<string, string> = {
  reported: 'Settled: reported',
  finished: 'Settled: finished',
  died: 'Settled: agent stopped',
  'launch-failed': 'Settled: launch failed',
  superseded: 'Settled: started again',
};

/** What became of the reservation, or of the checkpoint its agent was asked for. */
function noteOf(row: BudgetReservationRow): { text: string; signal: boolean } {
  if (row.status === 'settled') return { text: SETTLED[row.settleReason ?? ''] ?? 'Settled', signal: false };
  switch (row.checkpoint) {
    case 'requested': return { text: `Checkpoint requested${row.checkpointAt ? ` ${WHEN.format(new Date(row.checkpointAt))}` : ''}`, signal: true };
    case 'undelivered': return { text: 'Checkpoint request not delivered', signal: true };
    case 'reported': return { text: 'Checkpoint reported', signal: false };
    case 'stopped': return { text: 'Stopped after the checkpoint request', signal: false };
    case 'not-due': return { text: row.deadlineAt ? `Time budget ends ${WHEN.format(new Date(row.deadlineAt))}` : '—', signal: false };
  }
}

export function BudgetReservationsSection() {
  const { data: rows = [] } = useQuery({
    queryKey: BUDGET_RESERVATIONS_QUERY_KEY,
    queryFn: ({ signal }) => fetchBudgetReservations(signal),
    refetchInterval: REFRESH_MS,
  });
  if (rows.length === 0) return null;
  return (
    <section className="rounded-md border border-border bg-card" data-testid="usage-budget-reservations">
      <div className="flex flex-wrap items-baseline gap-2 border-b border-border px-3 py-2">
        <h2 className="text-sm font-medium">Budget reservations</h2>
        <span className="text-xs text-muted-foreground">Reserved is an estimate made at launch; recorded is the cost so far</span>
      </div>
      <div className={`${ROW} border-b border-border text-xs text-muted-foreground`}>
        <span className={AGENT}>Agent</span><span className="w-24">Issue</span><span className={`${WIDE} w-20`}>Role</span>
        <span className="w-24">State</span><span className={`${WIDE} w-64`}>Reservation</span>
        <span className="ml-auto w-20 text-right">Reserved</span><span className="w-20 text-right">Recorded</span>
      </div>
      {rows.map((row) => {
        const note = noteOf(row);
        return (
          <div key={row.id} className={ROW} data-testid={`budget-reservation-${row.id}`}>
            <span className={`${AGENT} font-mono-ui`} title={row.agentId}>{row.agentId}</span>
            <button type="button" className="w-24 truncate text-left font-mono-ui hover:underline" onClick={() => navigateToIssue(row.issueId)} title={`Open ${row.issueId}`}>{row.issueId}</button>
            <span className={`${WIDE} w-20 text-muted-foreground`}>{row.role}</span>
            <span className={`w-24 ${row.agentState === 'running' ? 'text-state-live' : 'text-muted-foreground'}`}>{AGENT_STATE[row.agentState]}</span>
            <span className={`order-last basis-full @[768px]/usage:order-none @[768px]/usage:w-64 @[768px]/usage:basis-auto ${note.signal ? 'text-foreground' : 'text-muted-foreground'}`}>{note.text}</span>
            <Money usd={row.estimateUsd} className="ml-auto w-20 text-right font-mono-ui text-muted-foreground" />
            <Money usd={row.recordedUsd} className="w-20 text-right font-mono-ui text-signal-cost-foreground" />
          </div>
        );
      })}
    </section>
  );
}
