/**
 * What `/workspace/:id` shows (PAN-6979, PAN-8029, PAN-8030). The workspace of
 * an issue has no page of its own: its address goes to the issue, on the tab
 * Folder for the old `?view=tools`, else on the tab Repositories. Every other
 * workspace opens the workspace view.
 */
import { useEffect } from 'react';

import { getWorkspaceRouteFromPath } from '../../App/routes';
import { useWorkspaceDetail } from './workspaceDetail';
import { WorkspaceView } from './WorkspaceView';

export interface WorkspaceRouteProps {
  workspaceId: string;
  /** Leaves the workspace view. */
  onBack: () => void;
}

export function WorkspaceRoute({ workspaceId, onBack }: WorkspaceRouteProps) {
  const { workspace, failed } = useWorkspaceDetail(workspaceId);
  const issueId = workspace?.kind === 'issue' ? workspace.issueId : null;

  useEffect(() => {
    // StrictMode runs this twice, and the operator can leave before the read answers.
    if (!issueId || getWorkspaceRouteFromPath() !== workspaceId) return;
    const tab = new URLSearchParams(window.location.search).get('view') === 'tools' ? 'folder' : 'repositories';
    window.history.replaceState(null, '', `/issues/${encodeURIComponent(issueId)}?tab=${tab}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, [issueId, workspaceId]);

  if ((!workspace && !failed) || issueId) {
    return <div className="p-6 text-sm text-muted-foreground" data-testid="workspace-view-loading"><h1 className="sr-only">Workspace</h1>Loading workspace…</div>;
  }
  return <WorkspaceView workspaceId={workspaceId} onBack={onBack} />;
}
