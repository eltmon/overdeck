/**
 * What the first screens say when something stops everything (PAN-8315): one line, the first that
 * applies, in words that need no knowledge of Overdeck. The reasons that the server gives can hold
 * paths and commands, so none of them shows here.
 */
import type { DiskAlertSnapshot, ShutdownSnapshot } from '@overdeck/contracts';
import type { ShownConnectionPhase } from '../../ConnectionStatus';
import type { SetupInstallTarget, SetupInstallTargets } from '../useSetupInstalls';

/** What Overdeck gets by itself at its start. */
export const PARTS = ['tools', 'herdr', 'tmux'] as const satisfies readonly SetupInstallTarget[];

export interface SimpleTroubleInput {
  shutdown: Pick<ShutdownSnapshot, 'phase'> | null;
  /** What the connection shows now, null while it is fine. */
  connection: ShownConnectionPhase | null;
  disk: DiskAlertSnapshot['level'] | undefined;
  /** Null until the server answered. */
  targets: SetupInstallTargets | null;
}

export interface SimpleTroubleLine {
  line: string;
  button?: { label: string; does: 'reconnect' | 'reload' | 'install' };
}

const TRY_AGAIN = 'Try again';

const CONNECTION: Record<ShownConnectionPhase, SimpleTroubleLine | null> = {
  unreachable: { line: 'Overdeck does not answer. It tries again by itself.', button: { label: TRY_AGAIN, does: 'reconnect' } },
  restarting: { line: 'Overdeck is starting again. One moment.' },
  unauthorized: { line: 'This page lost its connection to Overdeck.', button: { label: 'Load the page again', does: 'reload' } },
  delayed: { line: 'The connection is slow. Overdeck goes on by itself.' },
  reconnected: null,
};

export const failedParts = (targets: SetupInstallTargets | null): SetupInstallTarget[] =>
  PARTS.filter((part) => targets?.[part]?.job.state === 'failed');

export function simpleTrouble({ shutdown, connection, disk, targets }: SimpleTroubleInput): SimpleTroubleLine | null {
  if (shutdown) return { line: shutdown.phase === 'complete' ? 'Overdeck is switched off.' : 'Overdeck is shutting down.' };
  const lost = connection && CONNECTION[connection];
  if (lost) return lost;
  if (disk === 'critical') return { line: 'The disk of this computer is almost full. Overdeck needs some space to go on.' };
  if (failedParts(targets).length > 0) {
    return { line: 'One part of Overdeck did not arrive. It is not your fault.', button: { label: TRY_AGAIN, does: 'install' } };
  }
  return null;
}
