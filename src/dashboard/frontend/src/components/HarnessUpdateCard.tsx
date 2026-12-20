/**
 * HarnessUpdateCard — a failed background coding-agent CLI update in Needs you
 * (PAN-5108). Non-blocking and in the "System" group: no agent waits on it.
 * It shows the one-line reason, the model it blocks (if any), when Overdeck
 * retries, and the command to update by hand; there is nothing to answer or
 * open (PAN-6906).
 */
import { harnessUpdateRetryText } from '../lib/harnessAutoUpdate';
import type { Decision } from '../lib/useDecisions';
import styles from './styles/decisions.module.css';

export function HarnessUpdateCard({ decision }: { decision: Decision }) {
  const failure = decision.harnessUpdate;
  if (!failure) return null;
  const { blocksModel } = failure;

  return (
    <div className={styles.row} data-testid="harness-update-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>{decision.label}</span>
        </div>
        {blocksModel && (
          <p className={styles.prompt}>
            Launches of {blocksModel.model} need {failure.label} {blocksModel.minimum} or newer; this machine has {blocksModel.installed}.
          </p>
        )}
        <p className={styles.prompt}>{failure.error}</p>
        <p className={styles.meta}>
          {harnessUpdateRetryText(failure)} To update now, run:{' '}
          <code className={styles.mono}>{failure.command}</code>
        </p>
      </div>
    </div>
  );
}
