/**
 * Starts what the gate needs on the primary dashboard (PAN-7881): the timer that ends and deletes old
 * entries and old files of chat messages (PAN-7891), also with no page open, and the news of a changed list to the pages and to the push service. It is started after
 * every door has registered, because the first look may have a text for a writer.
 */
import { approvalGate } from './approval-gate.js';
import { chatFiles } from './chat-files.js';
import { pushToApprove } from './needs-you-push-service.js';
import { wakeNeedsYouWatch } from './needs-you-state.js';

export const APPROVAL_SWEEP_MS = 10 * 60_000;

function announce(): void {
  approvalGate.feed().then(({ entries }) => pushToApprove(entries)).catch((error: unknown) => {
    console.warn('[to-approve] no notification was sent:', error instanceof Error ? error.message : error);
  });
}

function sweep(): void {
  void chatFiles.sweep().catch(() => console.warn('[to-approve] the old files of chat messages could not be deleted'));
  try {
    approvalGate.sweep();
    // Also when nothing changed: the push service may have started after the last change.
    announce();
  } catch (error) {
    console.warn('[to-approve] the old entries could not be ended:', error instanceof Error ? error.message : error);
  }
}

/** Returns the function that stops both. */
export function startApprovalGate(): () => void {
  const off = approvalGate.onChange(() => {
    wakeNeedsYouWatch('toApprove');
    announce();
  });
  sweep();
  const timer = setInterval(sweep, APPROVAL_SWEEP_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    off();
  };
}
