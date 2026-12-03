import { IssueActionContextMenu, IssueActionDialogHost, useIssueActions } from '../IssueActionMenu';
import { ContextMenuContent } from '../shared/ContextMenu';

export function BacklogRowContextMenu({ issueId }: { issueId: string }) {
  const actions = useIssueActions(issueId);

  return (
    <>
      {actions.issue ? (
        <IssueActionContextMenu actions={actions} data-section="BacklogRowContextMenu (backlog row right-click)" />
      ) : (
        <ContextMenuContent className="w-[320px] font-sans">
          <div className="px-3 py-1.5 text-xs text-muted-foreground">
            {issueId} is not in the dashboard's issue list, so its actions are unavailable here.
          </div>
        </ContextMenuContent>
      )}
      <IssueActionDialogHost issueId={issueId} actions={actions} />
    </>
  );
}
