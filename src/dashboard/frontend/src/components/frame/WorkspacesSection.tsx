/**
 * WorkspacesSection — the left column's Workspaces section (PAN-5293 F-D9,
 * moved from Sidebar.tsx's Workspaces rail; PAN-6979 navigation option A).
 *
 * It lists work the operator set up on purpose (PAN-7144): tickets that span
 * projects or whose PRs were gathered, as `TicketWorkspacesList` rows, in
 * every mode, under the epics the operator keeps (PAN-7139); and with a project selected, the project's other rail rows
 * (operator scratch rows, favorited rows) in their kind-icon style with their
 * memory phase, then the Archived (N) expander. An ordinary issue is in
 * Issues, never here. With nothing to list it renders nothing. `+` opens a
 * new workspace. `useWorkspacesSectionRows` holds the rules.
 *
 * PAN-7480 D-11: it is one folded line at the end of the Issues pane, with an
 * amber dot when a ticket in it needs a person. It is always open with no single
 * project, and while the page of one of its workspaces or epics is on screen.
 */

import { useState } from 'react';
import { ChevronDown, ChevronRight, FileText, GitBranch, Home, Plus, type LucideIcon } from 'lucide-react';
import { useLeftLists } from '../../lib/leftLists';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { FoldedLine } from '../CommandDeck/ProjectTree/FoldedLine';
import { TicketWorkspacesList } from './TicketWorkspacesList';
import { isTicketOnScreen, ticketWorkspaceSummary } from './ticketWorkspaces';
import { useWorkspacesSectionRows } from './useWorkspacesSectionRows';
import { useDashboardStore } from '../../lib/store';
import { getPipelineIssuePhase, type PipelineIssuePhase } from '../../lib/pipeline-state';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { PullRequestBadge } from '../primitives/PullRequestBadge';
import { issuePullRequestBadgeLink } from '../primitives/issuePullRequest';
import type { WorkspaceRegistryRow } from './workspaceRows';
import { cn } from '../../lib/utils';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { WorkspacePageButton } from './WorkspacePageButton';

const WORKSPACE_KIND_ICONS: Record<WorkspaceRegistryRow['kind'], LucideIcon> = {
  main: Home,
  issue: GitBranch,
  scratch: FileText,
};

type RowPhase = Exclude<PipelineIssuePhase, 'ready'>;

const PHASE_LABELS: Record<RowPhase, string> = {
  ship: 'Ship', review: 'Review', work: 'Work', plan: 'Plan', todo: 'Todo',
};

const PHASE_DOT_CLASSES: Record<RowPhase, string> = {
  ship: 'bg-success', review: 'bg-warning', work: 'bg-info',
  plan: 'bg-signal-review', todo: 'bg-muted-foreground/30',
};

function WorkspaceRow({ ws, projectName, onSelect }: { ws: WorkspaceRegistryRow; projectName: string; onSelect: (id: string) => void }) {
  const Icon = WORKSPACE_KIND_ICONS[ws.kind];
  const issueId = ws.kind === 'issue' ? ws.issueId : null;
  // PAN-1990 ac2: issue rows badge their pipeline phase ('ready' reads as work).
  const phase = useDashboardStore((state): RowPhase | undefined => {
    if (!issueId) return undefined;
    const issue = issueByIdentifier(state.issuesRaw, issueId);
    if (!issue) return undefined;
    const derived = state.derivedIssueStateByIssueId[issue.identifier] ?? state.derivedIssueStateByIssueId[issue.identifier.toUpperCase()];
    const raw = getPipelineIssuePhase(derived, issue);
    return raw === 'ready' ? 'work' : raw;
  });
  const pr = useDashboardStore((state) => (issueId ? state.derivedIssueStateByIssueId[issueId.toUpperCase()]?.pr : undefined));
  const prLink = issueId ? issuePullRequestBadgeLink(pr) : null;
  // PAN-3286 FR-12: main/scratch rows show their memory-synthesized phase.
  const memoryPhase = ws.kind !== 'issue' ? ws.memoryPhase ?? null : null;
  // Every project's primary checkout is named "main"; name the project instead.
  const label = ws.kind === 'main' && ws.name === 'main' ? ws.projectName ?? projectName : ws.name;

  const props = {
    title: ws.title ?? ws.name,
    'data-testid': `sidebar-workspace-${ws.id}`,
    className: cn('flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm font-medium text-body-foreground', issueId ? 'min-w-0 flex-1' : 'list-row'),
  };
  const content = (
    <>
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{label}</span>
      {(phase || prLink) && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {prLink && <span data-testid={`sidebar-workspace-pr-${ws.id}`}><PullRequestBadge link={prLink} /></span>}
          {phase && <span className={`h-2 w-2 shrink-0 rounded-full ${PHASE_DOT_CLASSES[phase]}`} aria-hidden="true" />}
          {phase && <span className="text-[10px] text-muted-foreground">{PHASE_LABELS[phase]}</span>}
        </span>
      )}
      {memoryPhase && (
        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground" data-testid={`sidebar-workspace-memory-phase-${ws.id}`}>
          {memoryPhase}
        </span>
      )}
    </>
  );
  if (!issueId) return <button {...props} type="button" onClick={() => onSelect(ws.id)}>{content}</button>;
  return (
    <IssuePeek issueId={issueId} className="list-row flex items-center rounded-md pr-1">
      <IssueAnchor {...props} issueId={issueId}>{content}</IssueAnchor>
      <WorkspacePageButton workspaceId={ws.id} issueId={issueId} />
    </IssuePeek>
  );
}

export interface WorkspacesSectionProps {
  selectedProject: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onNewWorkspace: (projectKey?: string) => void;
  /** PAN-6979: opens the All workspaces page. */
  onOpenAllWorkspaces?: () => void;
  /** PAN-6979: the workspace on screen; its ticket row reads as current. */
  selectedWorkspaceId?: string | null;
  /** PAN-8030: the issue whose full page is on screen; its ticket row reads as current. */
  selectedIssueId?: string | null;
  /** PAN-7139: the epic whose page is on screen. */
  selectedEpicKey?: string | null;
}

export function WorkspacesSection({ selectedProject, selectedWorkspaceId: workspaceOnScreen = null, selectedIssueId = null, selectedEpicKey = null, onSelectWorkspace, onNewWorkspace, onOpenAllWorkspaces = () => {} }: WorkspacesSectionProps) {
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const unfolded = useLeftLists((state) => state.workspacesOpen);
  const { projectKey, projectName, tickets, sections, active, archived, empty } = useWorkspacesSectionRows(selectedProject);
  if (empty) return null;
  const hasTickets = sections.active.length + sections.finished.length > 0;
  const ticketRows = [...tickets.active, ...tickets.finished];
  const issueKey = selectedIssueId?.toLowerCase();
  const selectedWorkspaceId = workspaceOnScreen
    ?? (issueKey ? ticketRows.find((row) => row.issueId?.toLowerCase() === issueKey)?.id : undefined)
    ?? null;
  const onScreen = (selectedWorkspaceId !== null && [...ticketRows, ...active, ...archived].some((row) => isTicketOnScreen(row, selectedWorkspaceId)))
    || (selectedEpicKey !== null && [...sections.active, ...sections.finished].some((row) => row.type === 'epic' && row.epic.key === selectedEpicKey));
  const always = selectedProject === null || selectedProject === ALL_PROJECTS_KEY || onScreen;
  const open = always || unfolded;

  return (
    <section aria-label="Workspaces" data-testid="sidebar-workspaces">
      <FoldedLine
        testId="sidebar-workspaces-toggle"
        label="Workspaces"
        count={sections.active.length + sections.finished.length + active.length || archived.length}
        open={open}
        onToggle={always ? undefined : () => useLeftLists.setState({ workspacesOpen: !unfolded })}
        dot={ticketRows.some((row) => ticketWorkspaceSummary(row).signal.needsYou)}
        end={open && (
          <button
            type="button"
            data-testid="sidebar-new-workspace"
            onClick={() => onNewWorkspace(projectKey)}
            title="New workspace"
            aria-label="New workspace"
            className="list-row mr-2 rounded-md p-0.5 text-muted-foreground"
          >
            <Plus aria-hidden className="h-3.5 w-3.5" />
          </button>
        )}
      />
      {open && (
        <>
          {hasTickets && projectKey ? (
            <p data-testid="sidebar-workspaces-caption" className="px-2 pb-1 text-[11px] text-muted-foreground">Workspaces that include {projectName}</p>
          ) : null}
          {hasTickets ? (
            <TicketWorkspacesList
              sections={sections}
              selectedWorkspaceId={selectedWorkspaceId}
              selectedEpicKey={selectedEpicKey}
              onSelectWorkspace={onSelectWorkspace}
              onOpenAllWorkspaces={onOpenAllWorkspaces}
            />
          ) : null}
          {active.map((ws) => <WorkspaceRow key={ws.id} ws={ws} projectName={projectName} onSelect={onSelectWorkspace} />)}
          {archived.length > 0 && (
            <div>
              <button
                type="button"
                data-testid="sidebar-workspaces-archived-toggle"
                onClick={() => setArchivedExpanded((prev) => !prev)}
                aria-expanded={archivedExpanded}
                className="list-row flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground"
              >
                {archivedExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <span>Archived</span>
                <span className="ml-auto text-[11px] text-muted-foreground">{archived.length}</span>
              </button>
              {archivedExpanded && archived.map((ws) => <WorkspaceRow key={ws.id} ws={ws} projectName={projectName} onSelect={onSelectWorkspace} />)}
            </div>
          )}
        </>
      )}
    </section>
  );
}
