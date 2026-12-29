/**
 * Starts what the gate needs on the primary dashboard (PAN-7881): the timer that ends and deletes old
 * entries, also with no page open, and the news of a changed list to the pages. It is started after
 * every door has registered, because the first look may have a text for a writer.
 */
import { approvalGate } from './approval-gate.js';
import { wakeNeedsYouWatch } from './needs-you-state.js';

export const APPROVAL_SWEEP_MS = 10 * 60_000;

function sweep(): void {
  try {
    approvalGate.sweep();
  } catch (error) {
    console.warn('[to-approve] the old entries could not be ended:', error instanceof Error ? error.message : error);
  }
}

/** Returns the function that stops both. */
export function startApprovalGate(): () => void {
  const off = approvalGate.onChange(() => wakeNeedsYouWatch('toApprove'));
  sweep();
  const timer = setInterval(sweep, APPROVAL_SWEEP_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    off();
  };
}
