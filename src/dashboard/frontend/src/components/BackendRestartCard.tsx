/**
 * BackendRestartCard: the restart-recovery offer as one Needs-you row
 * (PAN-5091, PAN-5342, PAN-5803). It names the cause (a terminal-backend
 * restart, `pan shutdown` or an unclean restart of Overdeck), the time, and
 * the first stopped sessions. Overdeck never resumes them by itself, because
 * relaunching many harnesses into a host that just ran out of memory can
 * cause the same OOM again.
 *
 * Review… opens the restart-recovery dialog, where the operator picks what to
 * resume, resumes everything, stops a run, or drops the offer (D-14).
 */
import type { Decision } from '../lib/useDecisions';
import { CAUSE_BADGE, formatClock } from '../lib/restartRecoveryCopy';
import { useRestartRecoveryDialogStore } from '../lib/restartRecoveryDialogStore';
import styles from './styles/decisions.module.css';

const SHOWN_NAMES = 3;

function runLine(run: NonNullable<NonNullable<Decision['backendRestart']>['run']>): string {
  if (run.waitingForPressure) return 'Waiting for memory and CPU pressure to fall before the next resume.';
  return run.current ? `Resuming ${run.current} (${run.results.length + 1} so far).` : 'Resuming…';
}

export function BackendRestartCard({ decision }: { decision: Decision }) {
  const snapshot = decision.backendRestart;
  if (!snapshot) return null;
  const running = snapshot.run?.state === 'running';
  const agents = snapshot.agents ?? [];
  const names = [
    ...snapshot.conversations.map((conv) => conv.title || conv.name),
    ...agents.map((agent) => agent.issueId ?? agent.label),
  ];
  const idle = snapshot.idle?.length ?? 0;
  const failed = snapshot.run?.state === 'done' && snapshot.run.results.some((result) => result.outcome === 'failed');
  const shown = names.slice(0, SHOWN_NAMES).join(', ');
  const more = names.length > SHOWN_NAMES ? `, +${names.length - SHOWN_NAMES}` : '';

  let meta = 'Nothing resumes by itself.';
  if (running && snapshot.run) meta = runLine(snapshot.run);
  else if (failed) meta = 'Last run finished. Open to see what failed.';

  return (
    <div className={styles.row} data-testid="backend-restart-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge} title={decision.label}>{CAUSE_BADGE[snapshot.cause] ?? CAUSE_BADGE['backend-restart']}</span>
          <span className={`${styles.meta} ${styles.mono}`}>{formatClock(snapshot.lostAt ?? snapshot.run?.startedAt)}</span>
        </div>
        {names.length > 0 && (
          <p className={styles.prompt} data-testid="backend-restart-list">
            {names.length} stopped: {shown}{more}
          </p>
        )}
        {idle > 0 && (
          <p className={styles.meta} data-testid="backend-restart-idle">
            {idle} idle {idle === 1 ? 'conversation' : 'conversations'} {names.length > 0 ? 'also stopped' : 'stopped'}.
          </p>
        )}
        <p className={styles.meta} data-testid="backend-restart-run">{meta}</p>
        <div className={styles.secretForm}>
          <button
            type="button"
            className={styles.answer}
            onClick={() => useRestartRecoveryDialogStore.getState().openDialog()}
          >
            Review…
          </button>
        </div>
      </div>
    </div>
  );
}
