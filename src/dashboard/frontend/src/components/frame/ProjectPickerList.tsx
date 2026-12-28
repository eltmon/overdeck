/**
 * ProjectPickerList — the one list of project rows, shared by the project
 * switcher and the Home composer's project chip (PAN-6126 WI-1). A picker
 * surface owns its own trigger, portal/popover and footer rows; it renders its
 * project rows through this module so both menus agree on the order, the row,
 * the filter, the keys and the status word (PAN-7679).
 */

import type { KeyboardEvent, ReactNode } from 'react';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { DashboardState } from '../../lib/store';
import { useDashboardStore } from '../../lib/store';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { getPipelineIssuePhase } from '../../lib/pipeline-state';
import { useAgentsWorking } from '../../lib/selectors/agentsWorking';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { SCAN_WORDS } from '../CommandDeck/projectScan';
import { fetchProjects, type ProjectData } from '../CommandDeck/projectsData';
import { OwnerGroupHeader } from '../sidebar/OwnerGroupHeader';
import { projectMachineCounts, useFleetProjects } from '../sidebar/OtherMachineProjects';
import { OTHER_OWNER_KEY, useCollapsedOwners } from '../sidebar/projectOwners';
import { arrangeProjects, PROJECT_FILTER_THRESHOLD, SECTION_TITLES, STARRED_LIMIT, type ProjectSection } from '../../lib/projectOrder';
import { searchProjects } from '../../lib/projectSearch';
import { useSteadyOrder } from '../../lib/useSteadyOrder';
import { gapAge, useProjectsFreshness } from '../../lib/projectFreshness';
import { useListNews } from '../../lib/projectNews';
import { useProjectPersonal, useToggleProjectStar } from '../../lib/projectPersonal';
import { ProjectMark } from './ProjectMark';
import { ProjectNewsLinks } from './ProjectNewsLinks';
import { ProjectStarButton, type ProjectStarButtonProps } from './ProjectStarButton';
import { useTicketsBeingRead } from '../tickets-being-read/useTicketsBeingRead';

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

/** Owner groups that would bring the open menu above this many rows show only their heading and button. */
const MOUNTED_LIMIT = 100;
const OWNER_LIMIT = 12;
const MORE_STEP = 40;
const FOUND_LIMIT = 40;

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

/** The status word of each project, read once for the whole list. */
function useProjectStatusWords(projects: readonly ProjectData[], asleep: Readonly<Record<string, number>>): (project: ProjectData) => string {
  const working = new Map<string, number>();
  for (const { projectKey } of useAgentsWorking().rows) {
    if (projectKey) working.set(projectKey, (working.get(projectKey) ?? 0) + 1);
  }
  const inReview = useDashboardStore(useShallow((state) => Object.fromEntries(projects.map((project) => [project.key, countInReview(state, project)]))));
  const freshness = useProjectsFreshness(projects.length > 0);
  const reading = useTicketsBeingRead();
  const byKey = new Map(freshness.projects.map((project) => [project.key, project]));
  return (project) => {
    const runs = working.get(project.key) ?? 0;
    if (runs === 0 && asleep[project.key] !== undefined) return 'asleep';
    const word = projectStatusWord(runs, inReview[project.key] ?? 0);
    // PAN-7251: "idle" is a claim; make it only for a project that was scanned, or in which nothing is under way (PAN-7681).
    if (word !== 'idle') return word;
    if (project.scan && project.scan !== 'deferred') return SCAN_WORDS[project.scan].short;
    // PAN-7690: nor for one whose tickets are still being read.
    if (reading.some(({ projectKeys }) => projectKeys.includes(project.key))) return 'reading tickets';
    // PAN-7680: nor for one that was not checked lately.
    const age = gapAge(byKey.get(project.key), freshness.nowMs);
    return age ? age.failed ? 'not checked' : age.checked : word;
  };
}

/** The row classes (ProjectSwitcher.tsx, minus the selected color), for callers' own rows. */
export const PROJECT_ROW_CLASS = 'list-row flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium';

export interface ProjectPickerRowProps {
  project: ProjectData;
  /** "2 working", "asleep", "1 in review", "idle", "checked 5 hours ago". */
  status: string;
  /** How many machines hold the repository, this one counted. */
  machines?: number;
  /** A second line: what a search matched, when it is not the name. */
  why?: string;
  selected: boolean;
  /** Shows the Check icon on the selected row (Home only; D-8). */
  showCheck?: boolean;
  testId: string;
  title?: string;
  onPick: (project: ProjectData) => void;
  /** Absent: this project cannot be starred, and the row has no star. */
  star?: Pick<ProjectStarButtonProps, 'starred' | 'onToggle' | 'role'>;
  /** What changed there (PAN-7685), below the row: its links cannot be inside the row's button. */
  news?: ReactNode;
}

export function ProjectPickerRow({ project, status, machines, why, selected, showCheck, testId, title, onPick, star, news }: ProjectPickerRowProps) {
  return (
    <div role="none">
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
          <span className="min-w-0">
            <span className="block truncate">{project.name}</span>
            {why && <span className="block truncate text-[11px] text-muted-foreground">{why}</span>}
          </span>
          {machines && (
            <span className="shrink-0 text-[11px] text-muted-foreground" data-testid={`project-machine-count-${project.key}`}>· {machines} machines</span>
          )}
          <span className="ml-auto shrink-0 text-[11px] text-muted-foreground" data-testid={`project-status-${project.name}`}>{status}</span>
          {showCheck && selected && <Check aria-hidden size={14} className="shrink-0" />}
        </button>
        {star && <ProjectStarButton name={project.name} testId={`project-star-${project.key}`} {...star} />}
      </div>
      {news}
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
  /** Says under each row what changed there since the person looked (PAN-7685). */
  showNews?: boolean;
}

const sectionKey = (section: ProjectSection<ProjectData>) => `${section.id}:${section.owner ?? ''}`;
const shownLimit = (section: ProjectSection<ProjectData>) => (section.id === 'owner' ? OWNER_LIMIT : STARRED_LIMIT);

/** How many rows each section shows before a person asks for more. A group that was collapsed at the start mounts nothing yet. */
function firstRows(sections: ProjectSection<ProjectData>[], isCollapsed: (section: ProjectSection<ProjectData>) => boolean): Map<string, number> {
  const rows = new Map<string, number>();
  let mounted = 0;
  for (const section of sections) {
    const wanted = Math.min(section.projects.length, shownLimit(section));
    const collapsed = isCollapsed(section);
    const count = !collapsed && mounted + wanted > MOUNTED_LIMIT ? 0 : wanted;
    if (!collapsed) mounted += count;
    rows.set(sectionKey(section), count);
  }
  return rows;
}

/** Down and Up move between the rows and the search, Home and End go to the ends, Right goes to the row's star and Left back. */
function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const list = event.currentTarget;
  const from = event.target as HTMLElement;
  const search = list.querySelector('input');
  const rows = [...list.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  // The star stands beside its row. A heading or a "more" button is between two rows.
  const row = from.matches('[data-project-star]') ? from.previousElementSibling as HTMLElement : from;
  const before = rows.filter((item) => row.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_PRECEDING);
  const after = rows.filter((item) => row.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING);
  let to: Element | null | undefined;
  if (event.key === 'ArrowDown') to = after[0];
  else if (from === search) return; // the other keys move the caret
  else if (event.key === 'ArrowUp') to = before.at(-1) ?? search;
  else if (event.key === 'Home') to = rows[0];
  else if (event.key === 'End') to = rows.at(-1);
  else if (event.key === 'ArrowRight') to = from.parentElement?.querySelector(':scope > [data-project-star]');
  else if (event.key === 'ArrowLeft') to = row;
  else return;
  event.preventDefault();
  if (to instanceof HTMLElement) to.focus();
}

const HEADING_CLASS = 'mt-2 mb-0.5 px-3 text-[10px] font-medium uppercase tracking-widest text-muted-foreground';

/**
 * The search (above PROJECT_FILTER_THRESHOLD projects, or when one sleeps), then Starred,
 * Used lately and the owner groups. The order is taken when the list mounts
 * (a menu mounts it when it opens) and holds until it unmounts. An empty
 * `projects` renders no rows and no text: callers own their own empty state.
 */
export function ProjectPickerList({ projects, isSelected, onPick, rowTestId, filterTestId, showCheck, rowTitle, starRole, header, showNews = false }: ProjectPickerListProps) {
  const [filter, setFilter] = useState('');
  const [collapsedOwners, toggleOwner] = useCollapsedOwners();
  const [collapsedAtStart] = useState(collapsedOwners);
  /** Section → rows added by its "more" button. */
  const [added, setAdded] = useState<Readonly<Record<string, number>>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const { stars, lastUsed, tags, asleep, settled, canStar } = useProjectPersonal(projects.length > 0);
  const toggleStar = useToggleProjectStar();
  const newsOf = useListNews(showNews && projects.length > 0);
  const machines = projectMachineCounts(useFleetProjects());

  // A sleeping project without a star is only in the search (PAN-7684), so the search is there whenever one is.
  const listed = projects.filter(({ key }) => stars.has(key) || asleep[key] === undefined);
  const showFilter = projects.length > PROJECT_FILTER_THRESHOLD || listed.length < projects.length;
  const text = showFilter ? filter.trim() : '';

  const sections = useSteadyOrder(arrangeProjects(listed, { stars, lastUsed }), { held: settled, resetKey: String(settled) });
  const byOwner = sections.filter((section) => section.id === 'owner').length > 1;
  const isCollapsed = (section: ProjectSection<ProjectData>, owners: string[]) => (
    byOwner && section.id === 'owner' && owners.includes(section.owner ?? OTHER_OWNER_KEY)
  );
  const first = firstRows(sections, (section) => isCollapsed(section, collapsedAtStart));
  // Its own order, so that the sections come back as they were when the field is empty again.
  const results = searchProjects(projects, text, { stars, lastUsed, tags }).map((result) => ({ key: result.project.key, ...result }));
  const found = useSteadyOrder(results.length > 0 ? [{ id: 'owner', owner: null, projects: results }] : [], { held: settled, resetKey: `${settled} ${text}` })
    .flatMap((section) => section.projects);
  const shownFound = settled ? found.slice(0, FOUND_LIMIT) : [];
  const shown = text || !settled ? [] : sections.map((section) => {
    const collapsed = isCollapsed(section, collapsedOwners);
    const count = first.get(sectionKey(section))! + (added[sectionKey(section)] ?? 0);
    return { section, collapsed, rows: collapsed ? [] : section.projects.slice(0, count) };
  });
  const statusOf = useProjectStatusWords(text ? shownFound.map(({ project }) => project) : shown.flatMap(({ rows }) => rows), asleep);

  const showMore = (section: ProjectSection<ProjectData>, firstNew: ProjectData) => {
    const key = sectionKey(section);
    flushSync(() => setAdded((current) => ({ ...current, [key]: (current[key] ?? 0) + MORE_STEP })));
    // The button can be gone now, and focus with it. Its place holds the first new row.
    listRef.current?.querySelector<HTMLElement>(`[data-testid="${CSS.escape(rowTestId(firstNew))}"]`)?.focus();
  };

  const renderRow = (project: ProjectData, why?: string) => (
    <ProjectPickerRow
      key={project.key}
      project={project}
      status={statusOf(project)}
      machines={machines.get(project.key)}
      why={why}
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
      news={showNews && <ProjectNewsLinks parts={newsOf(project.key)} className="pb-1.5 pl-[34px] pr-2" />}
    />
  );

  return (
    <div ref={listRef} role="none" onKeyDown={moveFocus}>
      {showFilter && (
        <input
          type="text"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !shownFound[0]) return;
            // The pick closes the menu and focuses its button, which this key would press and so open the menu again.
            event.preventDefault();
            onPick(shownFound[0].project);
          }}
          placeholder="Name, issue number, path or a pasted link"
          aria-label="Search projects"
          data-testid={filterTestId}
          autoFocus
          className="mb-1 w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
      )}
      {header}
      {!settled && projects.length > 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">Loading projects…</p>}
      {settled && text && (
        <p role="status" className="px-2 py-1 text-[11px] text-muted-foreground">{found.length > 0 ? `${found.length} found` : 'Nothing found.'}</p>
      )}
      {shownFound.map(({ project, why }) => renderRow(project, why))}
      {shown.map(({ section, collapsed, rows }) => {
        const title = section.id === 'owner' && byOwner ? section.owner ?? 'Other' : SECTION_TITLES[section.id];
        const more = section.projects.length - rows.length;
        return (
          <div key={sectionKey(section)} role="group" aria-label={title}>
            {section.id === 'owner' && byOwner ? (
              <OwnerGroupHeader
                owner={section.owner}
                collapsed={collapsed}
                onToggle={toggleOwner}
                holdsActive={section.projects.some((p) => isSelected(p))}
              />
            ) : (sections.length > 1 || section.id !== 'owner') && <p aria-hidden className={HEADING_CLASS}>{title}</p>}
            {rows.map((project) => renderRow(project))}
            {!collapsed && more > 0 && (
              <button
                type="button"
                onClick={() => showMore(section, section.projects[rows.length]!)}
                aria-label={`${more} more in ${title}`}
                className="list-row w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
              >
                {more} more
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
