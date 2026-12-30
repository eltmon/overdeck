import { FolderOpen } from 'lucide-react';

import { cn } from '../../lib/utils';
import { useOpenIssueFolder } from '../issue-link/useOpenIssueFolder';
import { navigateToWorkspace } from '../workspace/openMainWorkspace';

/** A click on a ticket's row in Workspaces opens the issue, so this small button opens its folder: the tab Folder (PAN-8030). */
export function WorkspacePageButton({ workspaceId, issueId, className }: {
  workspaceId: string;
  issueId: string | null;
  className?: string;
}) {
  const openIssueFolder = useOpenIssueFolder(issueId);
  const label = issueId ? `Open the folder of ${issueId}` : 'Open the folder';
  return (
    <button
      type="button"
      data-testid={`workspace-page-${workspaceId}`}
      title={label}
      aria-label={label}
      className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', className)}
      onClick={(event) => {
        event.stopPropagation();
        if (issueId) openIssueFolder();
        else navigateToWorkspace(workspaceId);
      }}
    >
      <FolderOpen aria-hidden className="h-3.5 w-3.5" />
    </button>
  );
}
