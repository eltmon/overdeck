import { IssueActionContextMenu, IssueActionDialogHost, useIssueActions } from '../IssueActionMenu';
import { ContextMenuContent, ContextMenuLabel } from '../shared/ContextMenu';

export function BacklogRowContextMenu({ issueId }: { issueId: string }) {
  const actions = useIssueActions(issueId);

  return (
    <>
      {actions.issue ? (
        <IssueActionContextMenu actions={actions} data-section="BacklogRowContextMenu (backlog row right-click)" />
      ) : (
        <ContextMenuContent className="w-[320px] font-sans">
          <ContextMenuLabel>
            {issueId} is not in the dashboard's issue list, so its actions are unavailable here.
          </ContextMenuLabel>
        </ContextMenuContent>
      )}
      <IssueActionDialogHost issueId={issueId} actions={actions} />
    </>
  );
}
