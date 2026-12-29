/**
 * The command-palette row that opens Settings at Appearance (PAN-7928), also for somebody who types
 * what they want to change. The palette matches the whole input inside one keyword. Structurally
 * typed like palette-anywhere-actions.ts to avoid importing CommandPalette.
 */
import { Palette } from 'lucide-react';

import { requestSettingsSection } from '../lib/settingsSection';

export function appearancePaletteActions(onNavigate: (tab: string) => void) {
  return [
    {
      id: 'open-appearance',
      label: 'Open Appearance settings',
      description: 'Light or dark, theme, text size and what the colors mean',
      icon: Palette,
      group: 'Navigation',
      keywords: ['theme', 'dark', 'light', 'contrast', 'font', 'text size', 'colors'],
      onSelect: () => {
        requestSettingsSection('appearance');
        onNavigate('settings');
      },
    },
  ];
}
