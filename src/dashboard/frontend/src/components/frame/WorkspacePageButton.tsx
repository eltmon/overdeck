import { AppWindow } from 'lucide-react';

import { cn } from '../../lib/utils';

/** PAN-8027: a click on a ticket's row in Workspaces opens the drawer, so this small button opens its workspace page. */
export function WorkspacePageButton({ workspaceId, issueId, onOpen, className }: {
  workspaceId: string;
  issueId: string | null;
  onOpen: (workspaceId: string) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid={`workspace-page-${workspaceId}`}
      title="Open the workspace page"
      aria-label={issueId ? `Open the workspace page of ${issueId}` : 'Open the workspace page'}
      className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', className)}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(workspaceId);
      }}
    >
      <AppWindow aria-hidden className="h-3.5 w-3.5" />
    </button>
  );
}
