import type { ReactNode } from 'react';
import { rowNeedsAgentFor, type FeedIssueRow } from '@overdeck/contracts';
import { toast } from 'sonner';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { openNewConversationDialog } from '../newConversation/newConversationDialogStore';
import { FeedButton } from './FeedRow';

const firstMessage = (issueId: string): string =>
  `Feedback on ${issueId} has reached no agent. Read the newest file in .overdeck/feedback and the comments on the pull request. `
  + `Fix what they ask for on this branch, commit and push, then run: pan review request ${issueId}`;

/** The issue's workspace folder, asked from the server when the issue row does not carry it. */
async function workspacePathOf(issueId: string, known: string | undefined): Promise<string | null> {
  if (known) return known;
  try {
    const response = await fetch(`/api/workspaces/${encodeURIComponent(issueId)}`, { credentials: 'include' });
    const workspace = response.ok ? await response.json() as { exists?: boolean; path?: string } : null;
    return workspace?.exists && workspace.path ? workspace.path : null;
  } catch {
    return null;
  }
}

/**
 * PAN-7274: gets an agent for a row that waits for one. Feedback goes to a new conversation in the
 * issue's workspace, because a work agent cannot start without a plan or while changes are requested.
 * Without a known project and workspace nothing opens: the dialog would use another folder, and in the
 * project's own checkout the agent would commit to the main branch.
 * An issue that nobody began starts its work agent, or its planning when it has no plan yet.
 */
export function StartAgentButton({ row, onLeave, fallback = null }: {
  row: FeedIssueRow;
  /** The dialog opens: a panel around this button closes. */
  onLeave?: () => void;
  /** Stands there while nothing can start. */
  fallback?: ReactNode;
}) {
  const { all, state } = useIssueActions(row.issueId);
  if (rowNeedsAgentFor(row) === 'feedback') {
    const open = async () => {
      const cwd = await workspacePathOf(row.issueId, state.workspace?.path);
      if (cwd === null || row.projectKey === null) {
        toast.error(`The workspace of ${row.issueId} was not found, so no agent can start on this feedback.`);
        return;
      }
      onLeave?.();
      openNewConversationDialog({ projectKey: row.projectKey, cwd, issueId: row.issueId, message: firstMessage(row.issueId) });
    };
    return <FeedButton onClick={() => void open()}>Start agent</FeedButton>;
  }
  const start = all.find((view) => view.action.key === 'startAgent' && view.enabled) ?? all.find((view) => view.action.key === 'plan' && view.enabled);
  if (!start) return <>{fallback}</>;
  return (
    <FeedButton disabled={start.isPending} onClick={start.invoke}>
      {start.isPending ? 'Starting…' : start.action.key === 'plan' ? start.action.label : 'Start agent'}
    </FeedButton>
  );
}
