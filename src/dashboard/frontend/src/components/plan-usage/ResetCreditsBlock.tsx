/**
 * ResetCreditsBlock — banked rate-limit reset credits for the active account
 * (PAN-6058 FR-7, FR-8), under the account card in the usage drill-in.
 *
 * Codex: the count, the next expiry and Reset now. Reset now asks first
 * (Settings → Usage, "Ask before using a Codex reset credit"), then redeems
 * one credit through `POST /api/plan-usage/reset-credits/redeem` with an
 * idempotency key minted once per confirmed click. A retry after "Codex did
 * not answer" reuses that key, so it never spends a second credit. The
 * unanswered key is kept in sessionStorage per account, so closing the
 * popover or going Back and clicking again reuses it too; only a success or a
 * definite refusal clears it.
 * Claude: the count and expiry only, because Claude documents no request that
 * redeems a credit.
 */
import type { PlanUsageAccount, PlanUsageProvider } from '@overdeck/contracts';
import { Ticket } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { Modal } from '../shared/Modal';
import { redeemResetCredit } from './planUsageActions';
import { formatDuration, minutesToReset } from './usageFormat';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';

export interface ResetCreditsBlockProps {
  provider: PlanUsageProvider;
  account: PlanUsageAccount;
  nowMs: number;
  readOnly?: boolean;
}

const PENDING_REDEEM_PREFIX = 'overdeck.planUsage.pendingRedeem:';

/** The idempotency key of an attempt not yet answered for certain, kept across remounts. */
export function readPendingRedeemKey(accountKey: string): string | null {
  try {
    return window.sessionStorage.getItem(PENDING_REDEEM_PREFIX + accountKey);
  } catch {
    return null;
  }
}

function writePendingRedeemKey(accountKey: string, key: string | null): void {
  try {
    if (key === null) window.sessionStorage.removeItem(PENDING_REDEEM_PREFIX + accountKey);
    else window.sessionStorage.setItem(PENDING_REDEEM_PREFIX + accountKey, key);
  } catch {
    // Storage unavailable: the key lives in this component only.
  }
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

export function ResetCreditsBlock({ provider, account, nowMs, readOnly = false }: ResetCreditsBlockProps) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dontAsk, setDontAsk] = useState(false);
  /** The key of the attempt not yet answered for certain; a retry or a later Reset now reuses it. */
  const [attemptKey, setAttemptKeyState] = useState<string | null>(() => readPendingRedeemKey(account.key));
  const setAttemptKey = (key: string | null) => {
    setAttemptKeyState(key);
    writePendingRedeemKey(account.key, key);
  };
  const [pending, setPending] = useState(false);
  const [noAnswer, setNoAnswer] = useState(false);

  const credits = account.resetCredits;
  if (credits == null) return null; // An older dashboard (no resetCredits field) shows nothing.
  const count = credits.availableCount;
  const expiresIn = minutesToReset(credits.nextExpiresAt, nowMs);

  if (!credits.redeemable) {
    if (count <= 0) return null;
    return (
      <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-lg border border-border bg-background px-3 py-2" data-testid="plan-usage-reset-credits">
        <Ticket className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex min-w-0 flex-col text-[12.5px]">
          <span>
            {count} reset {plural(count, 'credit', 'credits')} banked
            {expiresIn !== null && <> · next expires in <span className="font-mono-ui">{formatDuration(expiresIn)}</span></>}
          </span>
          <span className="text-[11.5px] text-muted-foreground">Use them in {provider.name}. Overdeck shows them only.</span>
        </span>
      </div>
    );
  }

  const redeem = async (key: string) => {
    setPending(true);
    setNoAnswer(false);
    const result = await redeemResetCredit({ accountKey: 'codex:native', idempotencyKey: key });
    setPending(false);
    if (result.ok) {
      setAttemptKey(null);
      setDialogOpen(false);
      if (result.body.outcome === 'reset') toast.success(result.body.message);
      else toast(result.body.message);
      return;
    }
    if (result.retryable) {
      setNoAnswer(true);
      setDialogOpen(true);
      return;
    }
    setAttemptKey(null);
    setDialogOpen(false);
    toast.error(result.error);
  };

  const confirm = () => {
    if (dontAsk) setPrefs({ confirmResetCredit: false });
    const key = attemptKey ?? crypto.randomUUID();
    setAttemptKey(key);
    void redeem(key);
  };

  const resetNow = () => {
    if (prefs.confirmResetCredit) {
      setDontAsk(false);
      setNoAnswer(false);
      setDialogOpen(true);
      return;
    }
    confirm();
  };

  const close = () => {
    if (pending) return;
    setDialogOpen(false);
    setNoAnswer(false);
    // An attempt Codex did not answer may have gone through: keep its key, so the next
    // Reset now reuses it. Only a success or a definite refusal clears it.
  };

  return (
    <div className="mx-3 mt-2.5 flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2" data-testid="plan-usage-reset-credits">
      <Ticket className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col text-[12.5px]">
        <span>{count} rate-limit {plural(count, 'reset', 'resets')} available</span>
        <span className="text-[11.5px] text-muted-foreground">
          {count > 0
            ? expiresIn === null ? 'No expiry reported' : <>Next expires in <span className="font-mono-ui">{formatDuration(expiresIn)}</span></>
            : 'None left on this account'}
        </span>
      </span>
      {!readOnly && (
        <button
          type="button"
          className="list-row shrink-0 rounded-md border border-border px-2 py-0.5 text-[11.5px] disabled:opacity-50"
          disabled={count <= 0 || pending}
          onClick={resetNow}
        >
          Reset now
        </button>
      )}
      {dialogOpen && (
        <Modal
          title={`Reset ${provider.name} limits?`}
          onClose={close}
          size="narrow"
          footer={(
            <>
              <button type="button" className="list-row rounded-md border border-border px-3 py-1 text-[12.5px]" disabled={pending} onClick={close}>Cancel</button>
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1 text-[12.5px] text-primary-foreground disabled:opacity-50"
                disabled={pending}
                onClick={confirm}
              >
                {pending ? 'Using reset…' : noAnswer ? 'Retry' : 'Reset now'}
              </button>
            </>
          )}
        >
          <p className="text-[12.5px] leading-relaxed">
            This uses one {provider.name} rate-limit reset credit for <b className="font-medium">{account.label}</b> and resets any eligible usage
            windows immediately. You have <span className="font-mono-ui">{count}</span>
            {expiresIn !== null && <>; the next one expires in <span className="font-mono-ui">{formatDuration(expiresIn)}</span></>}.
          </p>
          {noAnswer && (
            <p className="mt-2 text-[12.5px]" role="status">
              Codex did not answer. Retry uses the same request, so a second credit is never used.
            </p>
          )}
          {prefs.confirmResetCredit && !noAnswer && (
            <label className="mt-3 inline-flex items-center gap-1.5 text-[12.5px]">
              <input type="checkbox" checked={dontAsk} onChange={(event) => setDontAsk(event.target.checked)} />
              Don't ask again
            </label>
          )}
        </Modal>
      )}
    </div>
  );
}
