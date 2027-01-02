/**
 * Command-palette rows for the way back to the simple Home (PAN-8326) and for the trial of the first day
 * (PAN-8467): the same words and the same rules as the entries in the Help menu. The row is structurally typed like palette-anywhere-actions.ts to avoid
 * importing CommandPalette.
 */
import { FlaskConical, House, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { HOME_VIEW_FAILED, useGoToSimpleView } from '../lib/homeView';
import { trialEntries, useTrial, useTrialActions } from '../lib/trial';
import { trialStartWords } from './trial/trialStartWords';

export function useHomePaletteActions(onNavigate: (tab: string) => void) {
  const { go } = useGoToSimpleView(() => onNavigate('home'));
  const openTrial = useTrialActions(trialStartWords);
  const trialRows = trialEntries(useTrial(true)).filter((entry) => !entry.busy);

  return [
    {
      id: 'simple-view',
      label: 'Back to the simple view',
      description: 'Home looks as on the first day. Nothing is deleted.',
      icon: House,
      group: 'Navigation',
      keywords: ['simple view', 'first day', 'start simple'],
      onSelect: () => { go().catch(() => toast.error(HOME_VIEW_FAILED)); },
    },
    ...trialRows.map(({ id, label }) => ({
      id,
      label,
      description: id === 'trial-delete' ? 'It says first what was made in it.' : 'A second, empty Overdeck. Your own is not touched.',
      icon: id === 'trial-delete' ? Trash2 : FlaskConical,
      group: 'Navigation',
      keywords: ['trial', 'first day', 'try', 'demo'],
      onSelect: () => openTrial(id),
    })),
  ];
}
