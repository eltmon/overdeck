import { useConnectionPhase, type ConnectionPhase } from '../../lib/connectionState';

interface SendOutage {
  reason: string;
  /** Red for what is broken, amber for a restart, like the sign in the top bar. */
  tone: string;
}

const OUTAGES: Partial<Record<ConnectionPhase, SendOutage>> = {
  unreachable: { reason: "Can't reach the server", tone: 'text-destructive' },
  restarting: { reason: 'Overdeck is restarting', tone: 'text-warning-foreground' },
  unauthorized: { reason: 'Session refused', tone: 'text-destructive' },
};

/** Why nothing can be sent now, or null. `delayed` still sends. */
export function useSendOutage(): SendOutage | null {
  return OUTAGES[useConnectionPhase()] ?? null;
}

/**
 * PAN-7212: says at the message box that a send cannot work now. It lies in the
 * empty space under the box, so the box and the messages never move.
 */
export function ComposerOutageLine({ effect }: { effect: string }) {
  const outage = useSendOutage();
  if (outage === null) return null;
  const text = `${outage.reason} · ${effect}`;
  return (
    <p role="status" data-testid="composer-outage" title={text}
      className={`absolute inset-x-4 bottom-0 truncate text-center text-[11px] leading-4 ${outage.tone}`}>
      {text}
    </p>
  );
}
