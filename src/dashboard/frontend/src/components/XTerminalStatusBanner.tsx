import type { ReactNode } from 'react';
import type { TerminalConnectionStatus } from '../lib/terminalCloseStatus';

const TEXT: Record<Exclude<TerminalConnectionStatus, 'connected'>, string> = {
  reconnecting: 'Connection lost — reconnecting…',
  restarting: 'Dashboard restarting — reconnecting automatically…',
  'backend-down': 'Herdr, the terminal backend, is not answering — retrying. If it stays down, restart Overdeck.',
  checking: 'Checking whether this session is still running…',
  ended: 'This session has ended.',
  'not-found': 'There is no terminal for this session.',
  stale: "This tab's terminal is gone. Open the agent from its issue.",
  refused: 'The machine refused this terminal',
  failed: 'Connection unavailable.',
};

const RETRY_LABEL: Partial<Record<TerminalConnectionStatus, string>> = {
  ended: 'Try again',
  'not-found': 'Try again',
  failed: 'Reconnect',
  refused: 'Try again',
};

const BUTTON_CLASS = 'rounded-md border border-border bg-muted px-3 py-1 text-sm text-foreground transition-colors hover:bg-accent';

/** The way out of a terminal that is gone: the transcript of the same agent (PAN-7454). */
export function OpenConversationButton({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} className={BUTTON_CLASS}>Open conversation</button>;
}

/**
 * The line at the bottom of a terminal that is not connected: what happened, a
 * retry when nothing retries by itself, and the host's `wayOut` when the
 * terminal is gone.
 */
export function XTerminalStatusBanner({ status, refusal, onReconnect, wayOut }: {
  status: TerminalConnectionStatus;
  /** The server's reason for `refused`. */
  refusal?: string;
  onReconnect: () => void;
  wayOut?: ReactNode;
}) {
  if (status === 'connected') return null;
  const retryLabel = RETRY_LABEL[status];
  const gone = status === 'ended' || status === 'not-found' || status === 'stale';
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex flex-wrap items-center gap-3 rounded-lg border border-border bg-[var(--surface-overlay)] px-4 py-2 text-sm text-muted-foreground shadow-lg"
      >
        <span>{status === 'refused' && refusal ? `${TEXT.refused}: ${refusal}` : TEXT[status]}</span>
        {retryLabel && <button type="button" onClick={onReconnect} className={BUTTON_CLASS}>{retryLabel}</button>}
        {gone && wayOut}
      </div>
    </div>
  );
}
