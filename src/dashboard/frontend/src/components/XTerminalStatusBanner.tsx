/** The line at the bottom of a terminal that is not connected: what happened, and Reconnect when nothing retries. */
export type XTerminalConnectionStatus =
  | 'connected'
  | 'reconnecting'
  | 'restarting'
  /** Herdr did not answer; the terminal keeps retrying (PAN-7053). */
  | 'backend-down'
  /** The session is gone; nothing retries. */
  | 'ended'
  | 'failed';

const TEXT: Record<Exclude<XTerminalConnectionStatus, 'connected'>, string> = {
  reconnecting: 'Connection lost — reconnecting…',
  restarting: 'Dashboard restarting — reconnecting automatically…',
  'backend-down': 'Herdr, the terminal backend, is not answering — retrying. If it stays down, run `pan sync`.',
  ended: 'This session has ended.',
  failed: 'Connection unavailable.',
};

export function XTerminalStatusBanner({ status, onReconnect }: { status: XTerminalConnectionStatus; onReconnect: () => void }) {
  if (status === 'connected') return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex items-center gap-3 rounded-lg border border-border bg-card/90 px-4 py-2 text-sm text-muted-foreground shadow-lg backdrop-blur-sm"
      >
        <span>{TEXT[status]}</span>
        {(status === 'failed' || status === 'ended') && (
          <button
            type="button"
            onClick={onReconnect}
            className="rounded-md border border-border bg-muted px-3 py-1 text-sm text-foreground transition-colors hover:bg-accent"
          >
            Reconnect
          </button>
        )}
      </div>
    </div>
  );
}
