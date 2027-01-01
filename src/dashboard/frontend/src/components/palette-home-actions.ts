/**
 * Command-palette row for the way back to the simple Home (PAN-8326): the same words and the same rule as
 * the entry in the Help menu. The row is structurally typed like palette-anywhere-actions.ts to avoid
 * importing CommandPalette.
 */
import { House } from 'lucide-react';
import { toast } from 'sonner';

import { HOME_VIEW_FAILED, useGoToSimpleView } from '../lib/homeView';

export function useHomePaletteActions(onNavigate: (tab: string) => void) {
  const { go } = useGoToSimpleView(() => onNavigate('home'));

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
  ];
}
