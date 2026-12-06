/**
 * Command-palette actions for the Usage page (PAN-6056 WI-23): "Open Usage"
 * opens it as last left, "Open Usage: cost" opens the Cost view. Rows are
 * structurally typed like palette-anywhere-actions.ts to avoid importing
 * CommandPalette.
 */
import { DollarSign, Gauge } from 'lucide-react';

import { navigateToUsage } from './usage/navigateToUsage';

export function usagePaletteActions(onNavigate: (tab: string) => void) {
  return [
    {
      id: 'open-usage',
      label: 'Open Usage',
      description: 'Plan limits, cost and tokens',
      icon: Gauge,
      group: 'Navigation',
      keywords: ['usage', 'limits', 'cost', 'tokens', 'spend'],
      onSelect: () => onNavigate('usage'),
    },
    {
      id: 'open-usage-cost',
      label: 'Open Usage: cost',
      description: 'API-price cost by model, project and issue',
      icon: DollarSign,
      group: 'Navigation',
      keywords: ['usage', 'cost', 'spend', 'money', 'costs'],
      onSelect: () => navigateToUsage('metric=cost'),
    },
  ];
}
