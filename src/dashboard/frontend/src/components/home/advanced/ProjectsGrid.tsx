/**
 * PAN-6033 (FR-16) — Advanced Home's Projects: a grid with New project and
 * Clone from GitHub. PAN-7679: Starred, Used lately, then the other projects
 * by owner, the busiest first (visible feature count, then name). The order
 * holds while the pointer or the focus is on the tiles. PAN-7685: each tile says what changed
 * there since the person looked.
 */
import { useState } from 'react';
import { arrangeProjects, SECTION_TITLES, STARRED_LIMIT } from '../../../lib/projectOrder';
import { useListNews } from '../../../lib/projectNews';
import { useProjectPersonal, useToggleProjectStar } from '../../../lib/projectPersonal';
import { useSteadyOrder } from '../../../lib/useSteadyOrder';
import { ProjectNewsLinks } from '../../frame/ProjectNewsLinks';
import { ProjectStarButton } from '../../frame/ProjectStarButton';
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
  const { stars, lastUsed, settled, canStar } = useProjectPersonal(projects.length > 0);
  const toggleStar = useToggleProjectStar();
  const newsOf = useListNews(projects.length > 0);
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);

  const active = new Map(projects.map((project) => [project.key, filterSpecOnlyPlanned(project.features, showPlannedBacklog).length]));
  const activeOf = (project: ProjectData) => active.get(project.key) ?? 0;
  const ranked = [...projects].sort((a, b) => activeOf(b) - activeOf(a) || a.name.localeCompare(b.name));
  const sections = useSteadyOrder(arrangeProjects(ranked, { stars, lastUsed }), {
    held: settled && (pointerInside || focusInside),
    resetKey: String(settled),
  });
  const groups = (['starred', 'used', 'owner'] as const)
    .map((id) => ({ id, projects: sections.filter((section) => section.id === id).flatMap((section) => section.projects) }))
    .filter((group) => group.projects.length > 0);

  const tile = (project: ProjectData) => (
    <div key={project.key} className="min-w-0 rounded-lg border border-border bg-card shadow-card transition-colors hover:bg-accent">
      <div className="flex min-w-0 items-center pr-1">
        <button
          type="button"
          data-testid={`home-project-${project.name}`}
          onClick={() => onSelectProject?.(project.name)}
          title={project.scan && project.keptAt ? `${project.path} · ${keptWords(project.scan, project.keptAt)}` : project.path}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-2.5 pl-3 pr-2 text-left text-[13px] font-medium text-foreground"
        >
          <RowDot tone={activeOf(project) > 0 && !project.keptAt ? 'live' : 'waiting'} />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
          {activeOf(project) > 0 && (
            <span data-testid="home-project-active-count" className="text-xs tabular-nums text-muted-foreground">
              {activeOf(project)}{project.scan && project.keptAt ? ` at ${scanTime(project.keptAt)}` : ''}
            </span>
          )}
        </button>
        {canStar(project.key) && (
          <ProjectStarButton
            name={project.name}
            testId={`project-star-${project.key}`}
            starred={stars.has(project.key)}
            onToggle={() => toggleStar(project.key, !stars.has(project.key))}
          />
        )}
      </div>
      <ProjectNewsLinks parts={newsOf(project.key)} className="pb-2 pl-7 pr-3" />
    </div>
  );

  return (
    <div data-testid="home-projects">
      <HomeSection title="Projects" count={projects.length > 0 ? projects.length : undefined} bare>
        <div className="-mt-1 mb-3 flex flex-wrap gap-2">
          {onNewProject && (
            <RowButton testId="home-new-project" onClick={onNewProject}>New project</RowButton>
          )}
          <RowButton variant="quiet" onClick={() => useAddProjectDialog.getState().show('clone')}>Clone from GitHub</RowButton>
        </div>
        {isLoading || (projects.length > 0 && !settled) ? (
          <div className="rounded-lg border border-border p-4 text-sm text-muted-foreground">Loading projects…</div>
        ) : isError ? (
          <div className="rounded-lg border border-border p-4 text-sm text-state-stuck" role="alert">
            Projects could not be loaded. The rest of Home is still available.
          </div>
        ) : projects.length > 0 ? (
          <div
            className="flex flex-col gap-4"
            onPointerEnter={() => setPointerInside(true)}
            onPointerLeave={() => setPointerInside(false)}
            onFocus={() => setFocusInside(true)}
            // Safari focuses no button that is clicked, and after a tap the pointer is gone: the star would move its tile at once.
            onClickCapture={(event) => { (event.target as Element).closest('button')?.focus(); }}
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false); }}
          >
            {groups.map((group) => (
              <section key={group.id} aria-label={SECTION_TITLES[group.id]} data-testid={`home-projects-${group.id}`}>
                {(groups.length > 1 || group.id !== 'owner') && (
                  <h3 className="mb-2 text-xs font-medium text-muted-foreground">{SECTION_TITLES[group.id]}</h3>
                )}
                <div className="grid grid-cols-1 gap-2 @[640px]/home:grid-cols-[repeat(auto-fill,minmax(180px,1fr))]">
                  <ShowMore
                    rows={group.projects.map(tile)}
                    limit={group.id === 'owner' ? PROJECTS_LIMIT : STARRED_LIMIT}
                    footerClassName="col-span-full py-1"
                  />
                </div>
              </section>
            ))}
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
