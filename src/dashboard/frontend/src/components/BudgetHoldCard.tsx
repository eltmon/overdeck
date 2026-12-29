/**
 * BudgetHoldCard — one launch refused by a hard budget, in the Decisions panel
 * (PAN-6517 D-19; workers and reviews PAN-7866).
 *
 * Shows the issue, the scope and the reason, with settled and in-flight spend
 * on separate lines. The operator raises the matching limit (prefilled with the
 * amount that brings the scope back under it), or allows an unpriced model for
 * a pricing hold, types a reason, and resumes. Resuming never starts an agent:
 * the card says what follows, and the row leaves on the next poll.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { budgetResumeNextStep } from '@overdeck/contracts';

import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { formatCost } from '../lib/displayCurrency';
import {
  BUDGET_HOLDS_QUERY_KEY,
  budgetHoldMetric,
  budgetHoldReasonText,
  type BudgetResumeBody,
  resumeBudgetHold,
  suggestedBudgetAdd,
} from '../lib/budgetHolds';
import styles from './styles/decisions.module.css';

const METRIC_LABEL = { usd: 'Add dollars', minutes: 'Add minutes', retries: 'Add retries' } as const;

export function BudgetHoldCard({ decision }: { decision: Decision }) {
  const hold = decision.budgetHold;
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState(() => (hold ? String(suggestedBudgetAdd(hold)) : '1'));
  const [allowUnpriced, setAllowUnpriced] = useState(false);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [resumed, setResumed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!hold) return null;
  const holdId = hold.id;
  const metric = budgetHoldMetric(hold.reason);
  const pricing = hold.reason === 'pricing-unknown';
  const amountValue = Number(amount);
  const amountValid = metric === null || (Number.isFinite(amountValue) && amountValue > 0 && (metric === 'usd' || Number.isInteger(amountValue)));
  const canResume = !sending && !resumed && reason.trim() !== '' && amountValid && (!pricing || allowUnpriced);

  async function resume() {
    const body: BudgetResumeBody = { reason: reason.trim() };
    if (metric !== null) body.add = { [metric]: amountValue };
    if (pricing) body.allowUnpriced = true;
    setSending(true);
    setError(null);
    const failure = await resumeBudgetHold(holdId, body);
    if (failure) setError(failure);
    else setResumed(true);
    setSending(false);
    await queryClient.invalidateQueries({ queryKey: BUDGET_HOLDS_QUERY_KEY });
  }

  const showsSpend = hold.detail.settled !== undefined || hold.detail.inFlight !== undefined;

  return (
    <div
      className={`${styles.row} ${styles.rowBlocking}`}
      data-testid="budget-hold-card"
      data-decision-id={decision.id}
      data-blocking="true"
    >
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={`${styles.badge} ${styles.badgeBlocking}`}>{describePendingInput(decision.kinds)}</span>
          <span className={styles.subject}>{hold.issueId} · {hold.scope} budget</span>
        </div>
        <p className={styles.prompt} data-testid="budget-hold-reason">{hold.detail.launch === undefined ? 'Paused: ' : `Cannot start ${hold.detail.launch}: `}{budgetHoldReasonText(hold)}.</p>
        {showsSpend && (
          <div className={styles.meta}>
            <div data-testid="budget-hold-settled">Spent {formatCost(hold.detail.settled ?? 0)}</div>
            <div data-testid="budget-hold-in-flight">In flight {formatCost(hold.detail.inFlight ?? 0)}</div>
          </div>
        )}
        {resumed ? (
          <p role="status" className={styles.prompt}>Resumed. {budgetResumeNextStep(hold.detail.launchRole)}</p>
        ) : (
          <div className={styles.secretForm}>
            {metric !== null && (
              <input
                type="number"
                min={metric === 'usd' ? '0.01' : '1'}
                step={metric === 'usd' ? '0.01' : '1'}
                aria-label={METRIC_LABEL[metric]}
                data-testid="budget-hold-amount"
                className={styles.levelSelect}
                value={amount}
                disabled={sending}
                onChange={(event) => setAmount(event.target.value)}
              />
            )}
            {pricing && (
              <label className={styles.meta}>
                <input
                  type="checkbox"
                  data-testid="budget-hold-allow-unpriced"
                  checked={allowUnpriced}
                  disabled={sending}
                  onChange={(event) => setAllowUnpriced(event.target.checked)}
                />
                {' '}Allow unpriced model for this run
              </label>
            )}
            <input
              type="text"
              aria-label="Reason"
              data-testid="budget-hold-reason-input"
              className={styles.levelSelect}
              placeholder="reason (kept in the audit log)"
              maxLength={500}
              value={reason}
              disabled={sending}
              onChange={(event) => setReason(event.target.value)}
            />
            <button type="button" className={styles.answer} disabled={!canResume} onClick={() => void resume()}>
              Resume
            </button>
          </div>
        )}
        {error && <p role="alert" className={styles.meta}>{error}</p>}
      </div>
    </div>
  );
}
