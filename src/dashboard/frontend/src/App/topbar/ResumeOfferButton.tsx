/**
 * The top bar's Resume control (PAN-6011): shown while interrupted work is
 * offered, or a run is in progress, also one of idle conversations only. Idle
 * conversations alone show nothing and are not counted by default, because no
 * turn was cut off (PAN-7512); the
 * command palette reaches them.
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
  if (!summary || (summary.offered === 0 && !summary.running)) return null;

  const cause = CAUSE_BADGE[summary.cause] ?? CAUSE_BADGE['backend-restart'];
  const running = summary.running;

  let text: ReactNode;
  let label: string;
  let title: string;

  if (!running) {
    const { idle, offered } = summary;
    const clock = formatClock(summary.lostAt);
    const at = clock ? ` at ${clock}` : '';
    const sessions = offered === 1 ? 'session' : 'sessions';
    text = (
      <>
        <span className="max-sm:hidden group-data-[out~=sign-words]/topbar:hidden">Resume </span>
        <span className="tabular-nums">{offered}</span>
      </>
    );
    label = `Resume ${offered} stopped ${sessions}…`;
    title = `${cause}${at}: ${offered} ${sessions} stopped${idle > 0 ? `, and ${idle} idle` : ''}. Open the resume dialog.`;
  } else if (running.total > 0) {
    const { finished, total, waitingForPressure } = running;
    text = (
      <>
        <span className="max-sm:hidden group-data-[out~=sign-words]/topbar:hidden">Resuming </span>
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
      className="chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent group-data-[out~=padding]/topbar:gap-1 group-data-[out~=padding]/topbar:px-1.5"
    >
      <span
        aria-hidden="true"
        data-testid="topbar-resume-offer-dot"
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? 'bg-state-live' : 'bg-state-needs-you'}`}
      />
      {text}
    </button>
  );
}
