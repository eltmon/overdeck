/**
 * PAN-6979 · what `/workspace/:id` shows. A ticket workspace (an issue row
 * with an issue id) opens the ticket workspace page from the approved design.
 * Its "Terminal and plan" header action opens the workspace view that page
 * replaced (terminal, xBRIEF plan, verification gates, memory, workspace
 * conversations, Timelapse) at `/workspace/:id?view=tools`, whose Back
 * returns to the ticket page. Every other workspace opens the workspace view.
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TerminalSquare } from 'lucide-react';

import { TicketWorkspacePage } from './TicketWorkspacePage';
import { fetchWorkspaceDetail, WorkspaceView } from './WorkspaceView';

type RouteView = 'ticket' | 'tools';

function viewFromUrl(): RouteView {
  if (typeof window === 'undefined') return 'ticket';
  return new URLSearchParams(window.location.search).get('view') === 'tools' ? 'tools' : 'ticket';
}

export interface WorkspaceRouteProps {
  workspaceId: string;
  /** Leaves a non-ticket workspace (the workspace view's Back). */
  onBack: () => void;
  /** Opens the All workspaces page (the ticket page's "Workspaces" back link). */
  onOpenAllWorkspaces: () => void;
}

export function WorkspaceRoute({ workspaceId, onBack, onOpenAllWorkspaces }: WorkspaceRouteProps) {
  const [view, setView] = useState<RouteView>(viewFromUrl);
  const { data: workspace } = useQuery({ queryKey: ['workspace-registry', workspaceId], queryFn: () => fetchWorkspaceDetail(workspaceId) });

  // Browser Back and Forward move between the ticket page and the tools view.
  useEffect(() => {
    const onPop = () => setView(viewFromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const show = (next: RouteView) => {
    setView(next);
    const path = `/workspace/${encodeURIComponent(workspaceId)}${next === 'tools' ? '?view=tools' : ''}`;
    if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState({ tab: 'workspace' }, '', path);
  };

  const isTicket = workspace?.kind === 'issue' && !!workspace.issueId;
  if (workspace === undefined) {
    return <div className="p-6 text-sm text-muted-foreground" data-testid="workspace-view-loading">Loading workspace…</div>;
  }
  if (isTicket && view === 'ticket') {
    return (
      <TicketWorkspacePage
        workspace={{
          id: workspace.id,
          issueId: workspace.issueId!,
          title: workspace.title,
          projectId: workspace.projectId,
          path: workspace.path,
          branchName: workspace.branchName ?? null,
          parentBranch: workspace.parentBranch ?? null,
          ...(workspace.lastAccessedAt ? { lastAccessedAt: workspace.lastAccessedAt } : {}),
        }}
        onBack={onOpenAllWorkspaces}
        headerActions={(
          <button
            type="button"
            data-testid="ticket-workspace-tools"
            onClick={() => show('tools')}
            className="inline-flex items-center gap-[6px] rounded-md border border-border px-3 py-1.5 text-[13px] text-foreground hover:bg-accent"
          >
            <TerminalSquare aria-hidden className="h-3.5 w-3.5" />Terminal and plan
          </button>
        )}
      />
    );
  }
  return <WorkspaceView workspaceId={workspaceId} onBack={isTicket ? () => show('ticket') : onBack} />;
}
