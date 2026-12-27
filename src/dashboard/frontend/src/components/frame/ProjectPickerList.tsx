/**
 * ProjectPickerList — the one project-picker row, status hook and owner-
 * grouped list shared by the project switcher and the Home composer's
 * project chip (PAN-6126 WI-1). A picker surface owns its own trigger,
 * portal/popover and footer rows; it renders its project rows through
 * this module so both menus agree on the row, the filter and the status
 * word.
 */

import type { ReactNode } from 'react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import type { DashboardState } from '../../lib/store';
import { useDashboardStore } from '../../lib/store';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { getPipelineIssuePhase } from '../../lib/pipeline-state';
import { useAgentsWorking } from '../../lib/selectors/agentsWorking';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { SCAN_WORDS } from '../CommandDeck/projectScan';
import { fetchProjects, type ProjectData } from '../CommandDeck/projectsData';
import { OwnerGroupHeader } from '../sidebar/OwnerGroupHeader';
import { ProjectMachineCount } from '../sidebar/OtherMachineProjects';
import { groupProjectsByOwner, OTHER_OWNER_KEY, useCollapsedOwners } from '../sidebar/projectOwners';
import { useProjectPersonal, useToggleProjectStar } from '../../lib/projectPersonal';
import { ProjectMark } from './ProjectMark';
import { ProjectStarButton, type ProjectStarButtonProps } from './ProjectStarButton';

/** The switcher's query, shared by every project picker (NFR-3): one poll, one cache entry. */
export function useDeckProjectList(): ProjectData[] {
  return useDeckProjectQuery().data ?? NO_PROJECTS;
}

const NO_PROJECTS: ProjectData[] = [];

function useDeckProjectQuery() {
  return useQuery({
    queryKey: ['command-deck-projects'],
    queryFn: fetchProjects,
    ...usePageStatusPolling('deckProjects', 30_000),
  });
}

/** PAN-7251: what an empty list means. The first answer takes seconds after a server start; "No projects" is a claim. */
export function useEmptyProjectListWords(): string {
  const { data, isError } = useDeckProjectQuery();
  if (data) return 'No projects';
  return isError ? 'Projects could not be loaded.' : 'Loading projects…';
}

/** Above this many projects the menu shows a filter input. */
export const PROJECT_FILTER_THRESHOLD = 8;

/** How many of the project's issues are in the In review phase. */
export function countInReview(state: Pick<DashboardState, 'issuesRaw' | 'derivedIssueStateByIssueId'>, project: ProjectData): number {
  let count = 0;
  for (const feature of project.features) {
    const derived = state.derivedIssueStateByIssueId[feature.issueId]
      ?? state.derivedIssueStateByIssueId[feature.issueId.toUpperCase()];
    if (getPipelineIssuePhase(derived, issueByIdentifier(state.issuesRaw, feature.issueId)) === 'review') count += 1;
  }
  return count;
}

/** F-D8: "<n> working", else "<n> in review", else "idle". */
export function projectStatusWord(working: number, inReview: number): string {
  return working > 0 ? `${working} working` : inReview > 0 ? `${inReview} in review` : 'idle';
}

/** The one status source for a project: both menus render through this hook. */
export function useProjectStatus(project: ProjectData): { working: number; inReview: number; word: string } {
  const working = useAgentsWorking({ projectKey: project.key }).count;
  const inReview = useDashboardStore((state) => countInReview(state, project));
  const word = projectStatusWord(working, inReview);
  // PAN-7251: "idle" is a claim; make it only for a project that was scanned.
  return { working, inReview, word: word === 'idle' && project.scan ? SCAN_WORDS[project.scan].short : word };
}

/** Its own component so only this row re-renders when the project's status changes. */
export function ProjectStatusWord({ project }: { project: ProjectData }) {
  const { word } = useProjectStatus(project);
  return (
    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground" data-testid={`project-status-${project.name}`}>
      {word}
    </span>
  );
}

/** The row classes (ProjectSwitcher.tsx, minus the selected color), for callers' own rows. */
export const PROJECT_ROW_CLASS = 'list-row flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium';

export interface ProjectPickerRowProps {
  project: ProjectData;
  selected: boolean;
  /** Shows the Check icon on the selected row (Home only; D-8). */
  showCheck?: boolean;
  testId: string;
  title?: string;
  onPick: (project: ProjectData) => void;
  /** Absent: this project cannot be starred, and the row has no star. */
  star?: Pick<ProjectStarButtonProps, 'starred' | 'onToggle' | 'role'>;
}

export function ProjectPickerRow({ project, selected, showCheck, testId, title, onPick, star }: ProjectPickerRowProps) {
  return (
    <div role="none" className="list-row flex w-full items-center rounded-md">
      <button
        type="button"
        role="menuitem"
        onClick={() => onPick(project)}
        title={title}
        data-testid={testId}
        aria-current={selected ? 'true' : undefined}
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium ${selected ? 'text-foreground' : 'text-body-foreground'}`}
      >
        <ProjectMark size="sm" name={project.name} projectKey={project.key} />
        <span className="truncate">{project.name}</span>
        <ProjectMachineCount projectKey={project.key} />
        <ProjectStatusWord project={project} />
        {showCheck && selected && <Check aria-hidden size={14} className="shrink-0" />}
      </button>
      {star && <ProjectStarButton name={project.name} testId={`project-star-${project.key}`} {...star} />}
    </div>
  );
}

export interface ProjectPickerListProps {
  projects: ProjectData[];
  isSelected: (project: ProjectData) => boolean;
  onPick: (project: ProjectData) => void;
  rowTestId: (project: ProjectData) => string;
  filterTestId: string;
  showCheck?: boolean;
  rowTitle?: (project: ProjectData) => string;
  /** The role of the star buttons: `menuitemcheckbox` when the list is inside a `role="menu"`. */
  starRole?: ProjectStarButtonProps['role'];
  /** Rendered between the filter input and the project rows (e.g. the switcher's All projects row). */
  header?: ReactNode;
}

/**
 * The filter input (above PROJECT_FILTER_THRESHOLD projects), the owner
 * groups and the rows. An empty `projects` renders no rows and no text:
 * callers own their own empty state.
 */
export function ProjectPickerList({ projects, isSelected, onPick, rowTestId, filterTestId, showCheck, rowTitle, starRole, header }: ProjectPickerListProps) {
  const [filter, setFilter] = useState('');
  const [collapsedOwners, toggleOwner] = useCollapsedOwners();
  const ownerGroups = groupProjectsByOwner(projects);
  const { stars, canStar } = useProjectPersonal();
  const toggleStar = useToggleProjectStar();

  const showFilter = projects.length > PROJECT_FILTER_THRESHOLD;
  const needle = filter.trim().toLowerCase();
  const filteredProjects = needle
    ? projects.filter((p) => p.name.toLowerCase().includes(needle) || p.key.toLowerCase().includes(needle))
    : projects;

  const renderRow = (project: ProjectData) => (
    <ProjectPickerRow
      key={project.key}
      project={project}
      selected={isSelected(project)}
      showCheck={showCheck}
      testId={rowTestId(project)}
      title={rowTitle?.(project)}
      onPick={onPick}
      star={canStar(project.key) ? {
        starred: stars.has(project.key),
        onToggle: () => toggleStar(project.key, !stars.has(project.key)),
        role: starRole,
      } : undefined}
    />
  );

  const rows = needle
    ? filteredProjects.map(renderRow)
    : ownerGroups.flatMap((group) => {
      const grouped = ownerGroups.length > 1;
      const groupCollapsed = grouped && collapsedOwners.includes(group.owner ?? OTHER_OWNER_KEY);
      const groupHeader = grouped && (
        <OwnerGroupHeader
          key={`owner-${group.owner ?? ''}`}
          owner={group.owner}
          collapsed={groupCollapsed}
          onToggle={toggleOwner}
          holdsActive={group.projects.some((p) => isSelected(p))}
        />
      );
      return [groupHeader, ...(groupCollapsed ? [] : group.projects).map(renderRow)];
    });

  return (
    <>
      {showFilter && (
        <input
          type="text"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !needle) return;
            const first = filteredProjects[0];
            if (first) onPick(first);
          }}
          placeholder="Filter projects"
          aria-label="Filter projects"
          data-testid={filterTestId}
          autoFocus
          className="mb-1 w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
      )}
      {header}
      {rows}
    </>
  );
}
