/**
 * BackendRestartCard: the restart-recovery offer as one Needs-you row
 * (PAN-5091, PAN-5342, PAN-5803). It names the cause (a terminal-backend
 * restart, `pan shutdown` or an unclean restart of Overdeck), the time, and
 * the first stopped sessions. By default they wait for the operator, because
 * relaunching many harnesses into a host that just ran out of memory can
 * cause the same OOM again. After a planned shutdown that reason does not
 * apply; resuming by itself is not built for it yet. While a run is going there is no such row
 * (PAN-7478): the top bar's Resume control shows its progress.
 *
 * Review… opens the restart-recovery dialog, where the operator picks what to
 * resume, resumes everything, stops a run, or drops the offer (D-14).
 */
import type { Decision } from '../lib/useDecisions';
import { CAUSE_BADGE, formatClock } from '../lib/restartRecoveryCopy';
import { useRestartRecoveryDialogStore } from '../lib/restartRecoveryDialogStore';
import styles from './styles/decisions.module.css';

const SHOWN_NAMES = 3;

export function BackendRestartCard({ decision }: { decision: Decision }) {
  const snapshot = decision.backendRestart;
  if (!snapshot) return null;
  const agents = snapshot.agents ?? [];
  const names = [
    ...snapshot.conversations.map((conv) => conv.title || conv.name),
    ...agents.map((agent) => agent.issueId ?? agent.label),
  ];
  const idle = snapshot.idle?.length ?? 0;
  const failed = snapshot.run?.state === 'done' && snapshot.run.results.some((result) => result.outcome === 'failed');
  const shown = names.slice(0, SHOWN_NAMES).join(', ');
  const more = names.length > SHOWN_NAMES ? `, +${names.length - SHOWN_NAMES}` : '';

  return (
    <div className={styles.row} data-testid="backend-restart-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge} title={decision.label}>{CAUSE_BADGE[snapshot.cause] ?? CAUSE_BADGE['backend-restart']}</span>
          <span className={`${styles.meta} ${styles.mono}`}>{formatClock(snapshot.lostAt ?? snapshot.run?.startedAt)}</span>
        </div>
        <p className={styles.prompt} data-testid="backend-restart-list">
          {names.length} stopped: {shown}{more}
        </p>
        {idle > 0 && (
          <p className={styles.meta} data-testid="backend-restart-idle">
            {idle} idle {idle === 1 ? 'conversation' : 'conversations'} also stopped.
          </p>
        )}
        <p className={styles.meta} data-testid="backend-restart-run">
          {failed ? 'Last run finished. Open to see what failed.' : 'Nothing resumes by itself.'}
        </p>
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
