/**
 * useWorkspacesSectionRows — what the left column's Workspaces section lists
 * for the selected project (PAN-7144). The section and the block around it
 * read the same answer, so an empty section leaves no heading, line or gap.
 */
import { useQuery } from '@tanstack/react-query';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { isHomedElsewhere, useIssueHomes } from '../../lib/issueHomes';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { fetchRegisteredProjects, findRegisteredProject } from '../CommandDeck/UnknownProjectState';
import { useEpicOpened } from '../epics/epicOpened';
import { useEpicList } from '../epics/useEpicList';
import { groupTicketWorkspaces, isTicketWorkspace, nestEpics, spansOrGathered, type SectionRows, type TicketWorkspaceGroups } from './ticketWorkspaces';
import { isRailWorkspace, isUserFacingWorkspace, sortWorkspaces, type WorkspaceRegistryRow } from './workspaceRows';

export async function fetchWorkspaceRegistry(): Promise<WorkspaceRegistryRow[]> {
  const res = await fetch('/api/workspace-registry');
  // A failed read is an error, never "no workspaces"; the query keeps its last good rows.
  if (!res.ok) throw new Error(`Could not read the workspace list (HTTP ${res.status})`);
  const data = await res.json();
  return Array.isArray(data?.workspaces) ? data.workspaces : [];
}

/** Every row of the registry; empty until the first read. */
export function useWorkspaceRegistry(): WorkspaceRegistryRow[] {
  const { data } = useQuery({
    queryKey: ['workspace-registry'],
    queryFn: fetchWorkspaceRegistry,
    ...usePageStatusPolling('workspaceRegistry', 10_000),
  });
  return Array.isArray(data) ? data : [];
}

export interface WorkspacesSectionRows {
  /** The selected project's registry key; undefined with no project, in All projects, or while unresolved. */
  projectKey: string | undefined;
  projectName: string;
  /** Tickets that span projects or were gathered: every project's, or the ones that include the selected project. */
  tickets: TicketWorkspaceGroups;
  /** The same tickets with the kept epics, active ones under theirs (PAN-7139). */
  sections: SectionRows;
  /** The selected project's other rows: the ones the operator made or favorited. */
  active: WorkspaceRegistryRow[];
  archived: WorkspaceRegistryRow[];
  empty: boolean;
}

export function useWorkspacesSectionRows(selectedProject: string | null): WorkspacesSectionRows {
  const { data: registeredProjects = [] } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
  });
  const homes = useIssueHomes(registeredProjects);
  const all = useWorkspaceRegistry();
  const epics = useEpicList();
  const openedAt = useEpicOpened((state) => state.openedAt);
  const scoped = selectedProject !== null && selectedProject !== ALL_PROJECTS_KEY;
  const project = scoped ? findRegisteredProject(registeredProjects, selectedProject) : undefined;
  const projectKey = project?.key;
  // A project selected but not (yet) resolved lists no tickets rather than every project's.
  const tickets = scoped && !projectKey ? { active: [], finished: [] } : groupTicketWorkspaces(all, projectKey);
  const sections = nestEpics({
    groups: tickets,
    epics: scoped && !project ? [] : epics,
    openedAt,
    rows: all,
    ...(project ? { project: { key: project.key, prefixes: project.issuePrefixes ?? [], isElsewhere: (id: string) => isHomedElsewhere(id, project.key, homes) } } : {}),
  });
  const rows = all.filter((row) => projectKey !== undefined && row.projectId === projectKey);
  // Ticket rows render in their own list; main checkouts show only when favorited (PAN-5233).
  const active = sortWorkspaces(rows.filter((row) => !row.isArchived && !isTicketWorkspace(row) && isRailWorkspace(row)));
  // An ordinary issue is in Issues, so its archived row does not count here either.
  const archived = sortWorkspaces(rows.filter((row) => row.isArchived && (row.kind !== 'issue' || spansOrGathered(row) || isUserFacingWorkspace(row))));
  return {
    projectKey,
    projectName: project?.name ?? projectKey ?? '',
    tickets,
    sections,
    active,
    archived,
    empty: sections.active.length + sections.finished.length + active.length + archived.length === 0,
  };
}
