/**
 * PAN-6033 (FR-16) — Advanced Home's Projects: a grid, busiest first (visible
 * feature count, then name), with New project and Clone from GitHub. Keeps
 * the loading, error and empty states of the old list.
 */
import type { ProjectData } from '../../CommandDeck/projectsData';
import { filterSpecOnlyPlanned } from '../../CommandDeck/projectsData';
import { keptWords, scanTime } from '../../CommandDeck/projectScan';
import { useAddProjectDialog } from '../../project/new/addProjectDialogStore';
import { HomeSection } from '../sheet/HomeSection';
import { RowDot } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { ShowMore } from '../sheet/ShowMore';
import { PROJECTS_LIMIT } from '../sheet/sheetLimits';

export function ProjectsGrid({
  projects,
  isLoading,
  isError,
  showPlannedBacklog,
  onSelectProject,
  onNewProject,
}: {
  projects: ProjectData[];
  isLoading: boolean;
  isError: boolean;
  showPlannedBacklog: boolean;
  onSelectProject?: (projectName: string) => void;
  onNewProject?: () => void;
}) {
  const ranked = projects
    .map((project) => ({ project, active: filterSpecOnlyPlanned(project.features, showPlannedBacklog).length }))
    .sort((a, b) => b.active - a.active || a.project.name.localeCompare(b.project.name));

  const tiles = ranked.map(({ project, active }) => (
    <button
      key={project.path}
      type="button"
      data-testid={`home-project-${project.name}`}
      onClick={() => onSelectProject?.(project.name)}
      title={project.scan && project.keptAt ? `${project.path} · ${keptWords(project.scan, project.keptAt)}` : project.path}
      className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left text-[13px] font-medium text-foreground shadow-card transition-colors hover:bg-accent"
    >
      <RowDot tone={active > 0 && !project.keptAt ? 'live' : 'waiting'} />
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {active > 0 && (
        <span data-testid="home-project-active-count" className="text-xs tabular-nums text-muted-foreground">
          {active}{project.scan && project.keptAt ? ` at ${scanTime(project.keptAt)}` : ''}
        </span>
      )}
    </button>
  ));

  return (
    <div data-testid="home-projects">
      <HomeSection title="Projects" count={projects.length > 0 ? projects.length : undefined} bare>
        <div className="-mt-1 mb-3 flex flex-wrap gap-2">
          {onNewProject && (
            <RowButton testId="home-new-project" onClick={onNewProject}>New project</RowButton>
          )}
          <RowButton variant="quiet" onClick={() => useAddProjectDialog.getState().show('clone')}>Clone from GitHub</RowButton>
        </div>
        {isLoading ? (
          <div className="rounded-lg border border-border p-4 text-sm text-muted-foreground">Loading projects…</div>
        ) : isError ? (
          <div className="rounded-lg border border-border p-4 text-sm text-state-stuck" role="alert">
            Projects could not be loaded. The rest of Home is still available.
          </div>
        ) : projects.length > 0 ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]">
            <ShowMore rows={tiles} limit={PROJECTS_LIMIT} footerClassName="col-span-full py-1" />
          </div>
        ) : (
          <div data-testid="home-projects-empty" className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">No projects yet.</p>
            <p className="mt-1">Create your first project to get started.</p>
            {onNewProject && (
              <div className="mt-3">
                <RowButton testId="home-new-project-empty" onClick={onNewProject}>New project</RowButton>
              </div>
            )}
          </div>
        )}
      </HomeSection>
    </div>
  );
}
