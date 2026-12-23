import type { ReactNode } from 'react';
import { IssueActionContextMenu, IssueActionDialogHost, useIssueActions } from '../IssueActionMenu';
import { ContextMenuContent } from '../shared/ContextMenu';

/** `leading`: menu items shown first (PAN-6397: the backlog Pickup section). */
export function BacklogRowContextMenu({ issueId, leading }: { issueId: string; leading?: ReactNode }) {
  const actions = useIssueActions(issueId);

  return (
    <>
      {actions.issue ? (
        <IssueActionContextMenu actions={actions} leading={leading} data-section="BacklogRowContextMenu (backlog row right-click)" />
      ) : (
        <ContextMenuContent className="w-[320px] font-sans">
          {leading}
          <div className="px-3 py-1.5 text-xs text-muted-foreground">
            {issueId} is not in the dashboard's issue list, so its actions are unavailable here.
          </div>
        </ContextMenuContent>
      )}
      <IssueActionDialogHost issueId={issueId} actions={actions} />
    </>
  );
}
