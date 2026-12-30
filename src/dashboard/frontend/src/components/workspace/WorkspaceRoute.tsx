/**
 * What `/workspace/:id` shows (PAN-6979, PAN-8029). The workspace of an issue
 * has no page of its own: its address goes to the issue, on the tab
 * Repositories. `?view=tools` ("Terminal and plan") keeps the workspace view
 * (terminal, xBRIEF plan, verification gates, memory, workspace conversations,
 * Timelapse), whose Back opens the issue. Every other workspace opens the
 * workspace view.
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { getWorkspaceRouteFromPath } from '../../App/routes';
import { fetchWorkspaceDetail, WorkspaceView } from './WorkspaceView';

const showsTools = () => new URLSearchParams(window.location.search).get('view') === 'tools';
const issueAddress = (issueId: string) => `/issues/${encodeURIComponent(issueId)}?tab=repositories`;

export interface WorkspaceRouteProps {
  workspaceId: string;
  /** Leaves the workspace view of a workspace that has no issue. */
  onBack: () => void;
}

export function WorkspaceRoute({ workspaceId, onBack }: WorkspaceRouteProps) {
  const [tools, setTools] = useState(showsTools);
  const { data: workspace } = useQuery({ queryKey: ['workspace-registry', workspaceId], queryFn: () => fetchWorkspaceDetail(workspaceId) });
  const issueId = workspace?.kind === 'issue' ? workspace.issueId : null;

  // Browser Back and Forward can change only the query.
  useEffect(() => {
    const onPop = () => setTools(showsTools());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    // StrictMode runs this twice, and the operator can leave before the read answers.
    if (!issueId || tools || getWorkspaceRouteFromPath() !== workspaceId) return;
    window.history.replaceState(null, '', issueAddress(issueId));
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, [issueId, tools, workspaceId]);

  if (workspace === undefined || (issueId && !tools)) {
    return <div className="p-6 text-sm text-muted-foreground" data-testid="workspace-view-loading">Loading workspace…</div>;
  }
  const openIssue = (id: string) => {
    window.history.pushState(null, '', issueAddress(id));
    window.dispatchEvent(new PopStateEvent('popstate'));
  };
  return <WorkspaceView workspaceId={workspaceId} onBack={issueId ? () => openIssue(issueId) : onBack} />;
}
