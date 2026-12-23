/**
 * PAN-6979 · what `/workspace/:id` shows. A ticket workspace (an issue row
 * with an issue id) opens the ticket workspace page from the approved design.
 * Its "Terminal and plan" header action opens the workspace view that page
 * replaced (terminal, xBRIEF plan, verification gates, memory, workspace
 * conversations, Timelapse) at `/workspace/:id?view=tools`, whose Back
 * returns to the ticket page. Every other workspace opens the workspace view.
 *
 * PAN-7144: `/workspace/ticket:<KEY>` names a ticket by its key and opens its
 * page with the gather panel open. A ticket that has no workspace yet gets the
 * page without one; gathering its pull requests creates it.
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TerminalSquare } from 'lucide-react';

import { fetchWorkspaceRegistry } from '../frame/useWorkspacesSectionRows';
import { TICKET_ROUTE_PREFIX } from './openMainWorkspace';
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

export function WorkspaceRoute(props: WorkspaceRouteProps) {
  return props.workspaceId.startsWith(TICKET_ROUTE_PREFIX)
    ? <TicketKeyRoute {...props} issueId={props.workspaceId.slice(TICKET_ROUTE_PREFIX.length)} />
    : <WorkspaceIdRoute {...props} />;
}

function TicketKeyRoute({ issueId, ...props }: WorkspaceRouteProps & { issueId: string }) {
  const { data, isPending } = useQuery({ queryKey: ['workspace-registry'], queryFn: fetchWorkspaceRegistry });
  if (isPending) {
    return <div className="p-6 text-sm text-muted-foreground" data-testid="workspace-view-loading">Loading workspace…</div>;
  }
  const row = data?.find((entry) => entry.kind === 'issue' && !entry.isArchived && entry.issueId?.toUpperCase() === issueId);
  return <TicketKeyPage {...props} issueId={issueId} rowId={row?.id ?? null} />;
}

/**
 * Gathering creates the workspace row while this page is open. The page it
 * opened with stays, so the finished panel does not open again and an error
 * in it is not lost; the row's own page opens from the Workspaces section.
 */
function TicketKeyPage({ issueId, rowId, ...props }: WorkspaceRouteProps & { issueId: string; rowId: string | null }) {
  const [openedRowId] = useState(rowId);
  return openedRowId
    ? <WorkspaceIdRoute {...props} workspaceId={openedRowId} gather />
    : <TicketWorkspacePage workspace={{ id: props.workspaceId, issueId, title: null }} onBack={props.onOpenAllWorkspaces} gather />;
}

function WorkspaceIdRoute({ workspaceId, onBack, onOpenAllWorkspaces, gather: gatherOnOpen = false }: WorkspaceRouteProps & { gather?: boolean }) {
  const [view, setView] = useState<RouteView>(viewFromUrl);
  const [gather, setGather] = useState(gatherOnOpen);
  const { data: workspace } = useQuery({ queryKey: ['workspace-registry', workspaceId], queryFn: () => fetchWorkspaceDetail(workspaceId) });

  // Browser Back and Forward move between the ticket page and the tools view.
  useEffect(() => {
    const onPop = () => setView(viewFromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const show = (next: RouteView) => {
    setView(next);
    setGather(false); // only the first visit opens the gather panel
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
        gather={gather}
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
