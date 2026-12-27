/**
 * PlanHomeDriftCard — the backlog order, order books or other planning files of a project are only on this computer (PAN-7324).
 * Non-blocking: no agent waits on it, but nobody else sees them. The card speaks to somebody who does not know git: what is
 * wrong, what it means, what the button does. Commits and file names are under Details only.
 *
 * After a repair the item goes away with the server's next list, so a toast says it too. A repair that is not possible can go
 * to a conversation: the dialog opens with a message, and the operator starts it.
 */
import { useState } from 'react';
import { type PlanHomeDrift, planHomeDriftFact, planHomeDriftTitle, type PlanHomeRepairResult } from '@overdeck/contracts';
import { toast } from 'sonner';

import { repairPlanHome } from '../lib/planHomes';
import type { Decision } from '../lib/useDecisions';
import { openNewConversationDialog } from './newConversation/newConversationDialogStore';
import styles from './styles/decisions.module.css';

function askAnAgent(home: PlanHomeDrift, result: PlanHomeRepairResult): void {
  openNewConversationDialog({
    projectKey: home.project,
    message: [
      `${planHomeDriftTitle(home)} (${home.name}). ${planHomeDriftFact(home)}. Repair in the dashboard could not join both versions${result.why ? `: ${result.why}` : ''}.`,
      `Local branch ${home.branch}, upstream ${home.upstream}.${result.details ? ` Message: ${result.details}` : ''}`,
      'Find out what each side changed and why, and propose which version is right. The rules are in the Overdeck repository: docs/BACKLOG-SEQUENCING.md, "When both sides changed".',
      "Do the work in your own git worktree, never in the project's main folder. Keep a backup of the local branch, never force a push, and show me the result before you push anything.",
    ].join('\n\n'),
  });
}

export function PlanHomeDriftCard({ decision }: { decision: Decision }) {
  const home = decision.planHomeDrift;
  const [repairing, setRepairing] = useState(false);
  /** `null`: no answer came. */
  const [result, setResult] = useState<PlanHomeRepairResult | null | undefined>(undefined);
  if (!home) return null;
  const { project, place } = home;
  const message = result ? result.details : home.details;
  const details = result?.repaired ? message : `${home.commits} ${home.commits === 1 ? 'commit' : 'commits'} on ${home.branch}, not on ${home.upstream}${message ? `. ${message}` : ''}`;
  const done = `Repaired. Everything is saved on ${place} again.`;

  async function repair() {
    setRepairing(true);
    const answer = await repairPlanHome(project);
    setResult(answer);
    setRepairing(false);
    if (answer?.repaired) toast.success(done, answer.details ? { description: 'Something still needs a look. It is in Activity.' } : undefined);
  }

  return (
    <div className={styles.row} data-testid="plan-home-drift-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>{home.name}</span>
        </div>
        {result?.repaired ? (
          <p role="status" className={styles.prompt}>{done}{result.details ? ' Something still needs a look: see Details.' : ''}</p>
        ) : (
          <>
            <p className={`${styles.prompt} ${styles.title}`}>{planHomeDriftTitle(home)}</p>
            <p className={styles.prompt}>
              {planHomeDriftFact(home)}{home.why ? `, because ${home.why}` : ''}. Other computers and agents see {home.onlyOrder ? 'an old order' : 'old versions'}.
            </p>
            {result === undefined && (
              <p className={styles.meta}>Repair makes a backup and then joins both versions. New entries from both stay. Where both ranked the backlog, the newer ranking counts.</p>
            )}
            {result === null && <p role="alert" className={styles.prompt}>The dashboard did not answer. If the repair worked, this card goes away by itself.</p>}
            {result && <p role="alert" className={styles.prompt}>Not repaired{result.why ? `: ${result.why}` : ''}. Nothing was changed.</p>}
            <div className={styles.secretForm}>
              {result && <button type="button" className={styles.answer} onClick={() => askAnAgent(home, result)}>Let an agent look at it</button>}
              <button type="button" className={styles.answer} disabled={repairing} onClick={() => void repair()}>
                {repairing ? 'Repairing…' : result === undefined ? 'Repair now' : 'Try again'}
              </button>
            </div>
          </>
        )}
        {details && (
          <details className={styles.details}>
            <summary>Details</summary>
            <p>{details}</p>
          </details>
        )}
      </div>
    </div>
  );
}
