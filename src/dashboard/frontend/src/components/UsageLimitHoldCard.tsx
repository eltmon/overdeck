/**
 * UsageLimitHoldCard: every session stopped at Claude Code's usage-limit menu
 * as one Needs-you row (PAN-5856). One line per session says whether it
 * resumes by itself at the reset time or waits for the operator. Resume all
 * now answers "Stop and wait for limit to reset" in each session, one at a
 * time, and sends it the continue message; it never picks usage credits. Stop
 * ends a run before its next session.
 */
import { useState } from 'react';
import type { UsageLimitHoldEntry, UsageLimitHoldRun } from '@overdeck/contracts';

import { navigateToDecisionSubject } from '../lib/navigateToDecision';
import { formatResetTime, postUsageLimitHold } from '../lib/usageLimitHold';
import type { Decision } from '../lib/useDecisions';
import styles from './styles/decisions.module.css';

function entryStatus(entry: UsageLimitHoldEntry): string {
  switch (entry.state) {
    case 'answering':
      return 'Answering the menu…';
    case 'message-owed':
      return 'Menu answered; continue message not delivered yet';
    case 'failed':
      return `Could not resume: ${entry.lastError ?? 'unknown error'}`;
    default:
      if (entry.resumeMode === 'operator') return 'Waits for you';
      return entry.resetsAt
        ? `Resumes automatically at ${formatResetTime(entry.resetsAt)}`
        : 'Resumes when you press Resume all';
  }
}

function runLine(run: UsageLimitHoldRun | null, autoResumeEnabled: boolean): string | null {
  const running = run?.state === 'running';
  if (running && run.waitingForPressure) return 'Waiting for memory and CPU pressure to fall before the next resume.';
  if (running && run.current) return `Resuming ${run.current} (${run.results.length + 1} of ${run.total}).`;
  if (!running && !autoResumeEnabled) return 'Automatic resume is off.';
  return null;
}

export function UsageLimitHoldCard({ decision }: { decision: Decision }) {
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const snapshot = decision.usageLimitHold;
  if (!snapshot) return null;
  const running = snapshot.run?.state === 'running';
  const run = runLine(snapshot.run, snapshot.autoResumeEnabled);

  const post = async (action: 'resume-all' | 'stop') => {
    setPosting(true);
    setError(await postUsageLimitHold(action));
    setPosting(false);
  };

  return (
    <div className={styles.row} data-testid="usage-limit-hold-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>Usage limit</span>
          <span className={styles.meta}>{decision.label}</span>
        </div>
        {snapshot.entries.map((entry) => (
          <p key={entry.session} className={styles.prompt} data-testid="usage-limit-hold-entry">
            <button
              type="button"
              className={styles.answer}
              onClick={() => navigateToDecisionSubject({
                id: entry.id,
                source: entry.kind === 'agent' ? 'agent' : 'conversation',
                issueId: entry.issueId ?? undefined,
              })}
            >
              {entry.label}
            </button>
            {' '}
            <span className={styles.meta}>{entryStatus(entry)}</span>
          </p>
        ))}
        {run && <p className={styles.meta} data-testid="usage-limit-hold-run">{run}</p>}
        {error && <p role="alert" className={styles.meta}>{error}</p>}
        <div className={styles.secretForm}>
          <button
            type="button"
            className={styles.answer}
            disabled={posting || running || snapshot.entries.length === 0}
            onClick={() => void post('resume-all')}
          >
            Resume all now
          </button>
          {running && (
            <button type="button" className={styles.answer} disabled={posting} onClick={() => void post('stop')}>
              Stop
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
