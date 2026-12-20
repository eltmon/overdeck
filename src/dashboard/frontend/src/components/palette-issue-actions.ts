/**
 * Command-palette action for the Start an issue dialog (PAN-6887). The palette
 * has no project of its own, so the dialog opens on the last real project and
 * shows its Project select. Rows are structurally typed like
 * palette-computer-use-actions.ts to avoid importing CommandPalette.
 */
import { ListPlus } from 'lucide-react';
import { readLastProjectKey } from '../lib/lastProject';
import { isRealProjectKey } from './CommandDeck/projectsData';
import { openStartIssueDialog } from './Stage/HomePane/startIssueDialogStore';

export function issuePaletteActions() {
  return [
    {
      id: 'new-issue',
      label: 'New issue…',
      description: 'Search this project\'s issues or create one',
      icon: ListPlus,
      group: 'Actions',
      keywords: ['issue', 'new', 'create', 'start', 'ticket', 'bug', 'plan'],
      onSelect: () => {
        const last = readLastProjectKey();
        openStartIssueDialog({ projectKey: isRealProjectKey(last) ? last : undefined, chooseProject: true });
      },
    },
  ];
}
