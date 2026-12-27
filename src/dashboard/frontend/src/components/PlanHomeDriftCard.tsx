/**
 * PlanHomeDriftCard — planning files of a project wait on the local branch and no longer reach its upstream (PAN-7324).
 * Non-blocking: no agent waits on it, but nobody else sees those plans, order books and backlog ranks. Repair combines both
 * sides and pushes. The item goes away with the server's next list; a refusal stays on the card with its reason.
 */
import { useState } from 'react';
import type { PlanHomeRepairResult } from '@overdeck/contracts';

import { repairPlanHome } from '../lib/planHomes';
import type { Decision } from '../lib/useDecisions';
import styles from './styles/decisions.module.css';

export function PlanHomeDriftCard({ decision }: { decision: Decision }) {
  const home = decision.planHomeDrift;
  const [repairing, setRepairing] = useState(false);
  const [result, setResult] = useState<PlanHomeRepairResult | null>(null);
  if (!home) return null;
  const { project } = home;

  async function repair() {
    setRepairing(true);
    setResult(null);
    setResult(await repairPlanHome(project));
    setRepairing(false);
  }

  return (
    <div className={styles.row} data-testid="plan-home-drift-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>{home.name}</span>
        </div>
        <p className={styles.prompt}>
          {home.commits} {home.commits === 1 ? 'commit' : 'commits'} with planning files on {home.branch} did not reach {home.upstream}. The oldest is from {home.since.slice(0, 10)}.
        </p>
        {home.reason && !result && <p className={styles.meta}>Last push: {home.reason}</p>}
        {result?.repaired ? (
          <p role="status" className={styles.prompt}>{result.message}</p>
        ) : (
          <>
            {result && <p role="alert" className={styles.prompt}>Not repaired: {result.message}</p>}
            <p className={styles.meta}>Repair combines both sides and pushes. The old local state stays in git, and nothing is forced.</p>
            <div className={styles.secretForm}>
              <button type="button" className={styles.answer} disabled={repairing} onClick={() => void repair()}>
                {repairing ? 'Repairing…' : 'Repair'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
