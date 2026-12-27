/**
 * The top bar's Resume control (PAN-6011): shown while the restart-recovery
 * offer stands or a run is in progress. Its dot asks for a person only while
 * interrupted work is offered, as the Needs-you row does (PAN-7478).
 * Click opens the restart-recovery dialog (offer, or the Running view during
 * a run). Aggregate chrome like NeedsYouIndicator: a leaf, never moved into
 * AppChrome.
 */
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../../lib/needsYouPush';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY, fetchBackendRestartRecovery } from '../../lib/backendRestartRecovery';
import { CAUSE_BADGE, formatClock } from '../../lib/restartRecoveryCopy';
import { useRestartRecoveryDialogStore } from '../../lib/restartRecoveryDialogStore';
import { resumeOfferSummary } from '../../lib/resumeOfferSummary';

export function ResumeOfferButton() {
  const polling = useNeedsYouPolling();
  const { data } = useQuery({
    queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY,
    queryFn: ({ signal }) => fetchBackendRestartRecovery(signal),
    ...polling,
    retry: false,
  });
  const summary = resumeOfferSummary(data);
  if (!summary) return null;

  const cause = CAUSE_BADGE[summary.cause] ?? CAUSE_BADGE['backend-restart'];
  const running = summary.running;

  let text: ReactNode;
  let label: string;
  let title: string;

  if (!running) {
    const { idle } = summary;
    // Interrupted work is the count; idle conversations alone are counted when nothing else is offered.
    const idleOnly = summary.offered === 0;
    const offered = idleOnly ? idle : summary.offered;
    const clock = formatClock(summary.lostAt);
    const at = clock ? ` at ${clock}` : '';
    const sessions = `${idleOnly ? 'idle ' : ''}${offered === 1 ? 'session' : 'sessions'}`;
    text = (
      <>
        <span className="max-sm:hidden">Resume </span>
        <span className="tabular-nums">{offered}</span>
      </>
    );
    label = `Resume ${offered} stopped ${sessions}…`;
    title = `${cause}${at}: ${offered} ${sessions} stopped${idle > 0 && !idleOnly ? `, and ${idle} idle` : ''}. Open the resume dialog.`;
  } else if (running.total > 0) {
    const { finished, total, waitingForPressure } = running;
    text = (
      <>
        <span className="max-sm:hidden">Resuming </span>
        <span className="tabular-nums">{finished}/{total}</span>
      </>
    );
    label = `Resume run in progress: ${finished} of ${total} finished`;
    title = `${cause}: resuming one at a time, ${finished} of ${total} finished.`
      + (waitingForPressure ? ' Waiting for memory and CPU pressure to fall.' : '')
      + ' Open to see progress.';
  } else {
    text = 'Resuming…';
    label = 'Resume run in progress';
    title = `${cause}: resuming one at a time. Open to see progress.`;
  }

  return (
    <button
      type="button"
      data-testid="topbar-resume-offer"
      data-phase={running ? 'running' : 'offer'}
      aria-label={label}
      title={title}
      onClick={() => useRestartRecoveryDialogStore.getState().openDialog()}
      className="chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent"
    >
      <span
        aria-hidden="true"
        data-testid="topbar-resume-offer-dot"
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? 'bg-state-live' : summary.offered > 0 ? 'bg-state-needs-you' : 'bg-state-waiting'}`}
      />
      {text}
    </button>
  );
}
