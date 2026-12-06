/**
 * Command-palette action for the restart-recovery dialog (PAN-6011).
 * Always listed; selecting it checks the offer once and opens the dialog, or
 * says there is nothing to resume. No React Query here: CommandPalette's
 * tests render without a QueryClientProvider. Rows are structurally typed
 * like palette-computer-use-actions.ts to avoid importing CommandPalette.
 */
import { RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { fetchBackendRestartRecovery } from '../lib/backendRestartRecovery';
import { useRestartRecoveryDialogStore } from '../lib/restartRecoveryDialogStore';
import { resumeOfferSummary } from '../lib/resumeOfferSummary';

export const NOTHING_TO_RESUME = 'Nothing to resume. No restart has left sessions stopped.';
export const COULD_NOT_CHECK = 'Could not check for stopped sessions. The dashboard did not answer.';

export async function openRestartRecoveryFromPalette(): Promise<void> {
  try {
    const snapshot = await fetchBackendRestartRecovery();
    if (resumeOfferSummary(snapshot)) {
      useRestartRecoveryDialogStore.getState().openDialog();
      return;
    }
    toast(NOTHING_TO_RESUME);
  } catch {
    toast(COULD_NOT_CHECK);
  }
}

export function restartRecoveryPaletteActions() {
  return [
    {
      id: 'review-restart-recovery',
      label: 'Review restart recovery…',
      description: 'Choose which stopped conversations and agents to resume after a restart',
      icon: RotateCcw,
      group: 'Actions',
      keywords: ['resume', 'restart', 'recovery', 'reboot', 'crash', 'stopped', 'sessions'],
      onSelect: () => void openRestartRecoveryFromPalette(),
    },
  ];
}
