/**
 * PAN-7684: the page Projects (`/projects`): every project, with what goes on in
 * it, its tags and when it was last checked. It shows what the dashboard knows
 * already: neither the page nor a filter makes the server check a project, and
 * no project counts as open here.
 */
import { useRef, useState } from 'react';
import type { ProjectFilter } from '@overdeck/contracts';

import type { ProjectData } from '../components/CommandDeck/projectsData';
import { useDeckProjectList, useEmptyProjectListWords } from '../components/frame/ProjectPickerList';
import { BUTTON_CLASS, ProjectFilters } from '../components/projects/ProjectFilters';
import { ProjectsTable } from '../components/projects/ProjectsTable';
import { useProjectStates } from '../components/projects/useProjectStates';
import { countCondition, filterProjects, filterSearch, NO_FILTER, readFilter, sortProjects } from '../lib/projectFilter';
import { useChangeProjectFilters, useProjectPersonal, useToggleProjectStar } from '../lib/projectPersonal';

/** "214 projects. 3 need you. 12 are asleep." */
function headingWords(all: number, needMe: number, asleep: number): string {
  return [
    `${all} ${all === 1 ? 'project' : 'projects'}.`,
    ...(needMe > 0 ? [`${needMe} ${needMe === 1 ? 'needs' : 'need'} you.`] : []),
    ...(asleep > 0 ? [`${asleep} ${asleep === 1 ? 'is' : 'are'} asleep.`] : []),
  ].join(' ');
}

export function ProjectsPage({ onOpenProject }: { onOpenProject: (projectName: string) => void }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [filter, setFilterState] = useState(() => readFilter(window.location.search));
  const projects = useDeckProjectList();
  const emptyWords = useEmptyProjectListWords();
  const personal = useProjectPersonal(projects.length > 0);
  const toggleStar = useToggleProjectStar();
  const changeSaved = useChangeProjectFilters();
  const { states, freshness, nowMs } = useProjectStates(projects, personal);

  // The address keeps the filter, so that a link and Back bring it again.
  const setFilter = (next: ProjectFilter) => {
    setFilterState(next);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${filterSearch(next)}`);
  };

  const rows = sortProjects(filterProjects(projects, states, filter), states);
  const isLoading = projects.length > 0 && !personal.settled;

  return (
    <div ref={scrollerRef} data-testid="projects-page" className="h-full w-full overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[1200px] px-4 py-6 md:px-8">
        <h1 className="text-[26px] font-medium leading-tight tracking-tight text-foreground">
          {projects.length === 0 ? emptyWords : headingWords(projects.length, countCondition(states, 'needs-me'), countCondition(states, 'asleep'))}
        </h1>
        {isLoading && <p className="mt-4 text-[13px] text-muted-foreground">Loading projects…</p>}
        {projects.length > 0 && !isLoading && (
          <>
            <ProjectFilters projects={projects} states={states} filter={filter} saved={personal.filters} onChange={setFilter} onChangeSaved={changeSaved} />
            {filter.condition === 'asleep' && (
              <p className="mt-3 max-w-[680px] text-[13px] text-muted-foreground">
                Overdeck does not check these projects by itself. Automatic merges, reviews and close-outs wait there until you wake them. Events and opening a project still work.
              </p>
            )}
            <p role="status" className="sr-only">{rows.length} shown</p>
            {rows.length === 0 ? (
              <div className="mt-4 flex items-center gap-3 text-[13px] text-muted-foreground">
                No project matches.
                <button type="button" className={BUTTON_CLASS} onClick={() => setFilter(NO_FILTER)}>Show all</button>
              </div>
            ) : (
              <ProjectsTable
                rows={rows}
                states={states}
                freshness={freshness}
                nowMs={nowMs}
                filterKey={filterSearch(filter)}
                scrollerRef={scrollerRef}
                onOpen={(project: ProjectData) => onOpenProject(project.name)}
                canChange={personal.canStar}
                onStar={toggleStar}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
