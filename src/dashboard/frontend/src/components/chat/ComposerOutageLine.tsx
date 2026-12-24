import { useConnectionPhase, type ConnectionPhase } from '../../lib/connectionState';

const REASONS: Partial<Record<ConnectionPhase, string>> = {
  unreachable: "Can't reach the server",
  restarting: 'Overdeck is restarting',
  unauthorized: 'Session refused',
};

/** Why nothing can be sent now, or null. `delayed` still sends. */
export function useSendOutage(): string | null {
  return REASONS[useConnectionPhase()] ?? null;
}

/**
 * PAN-7212: says at the message box that a send cannot work now. It lies in the
 * empty space under the box, so the box and the messages never move.
 */
export function ComposerOutageLine({ effect }: { effect: string }) {
  const reason = useSendOutage();
  if (reason === null) return null;
  return (
    <p role="status" data-testid="composer-outage" title={`${reason} · ${effect}`}
      className="absolute inset-x-4 bottom-0 truncate text-center text-[11px] leading-4 text-destructive">
      {reason} · {effect}
    </p>
  );
}
