import { IssueActionDialogHost, IssueActionInlineBody, useIssueActions } from '../IssueActionMenu';

export function BacklogIssueActions({ issueId }: { issueId: string }) {
  const actions = useIssueActions(issueId);

  if (!actions.issue) {
    return (
      <p data-testid="backlog-issue-actions-missing" className="text-xs text-muted-foreground">
        {issueId} is not in the dashboard's issue list, so its actions are unavailable here.
      </p>
    );
  }

  return (
    <section data-testid="backlog-issue-actions">
      <IssueActionInlineBody actions={actions} />
      <IssueActionDialogHost issueId={issueId} actions={actions} />
    </section>
  );
}
