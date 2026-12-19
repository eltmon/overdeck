/**
 * `/m/timelapse`: the registered projects whose codebase timelapse the phone
 * can open (PAN-6709 FR-1). The list shares its query with the conversation
 * list and the issue sheet (D7).
 */
import { useQuery } from '@tanstack/react-query';

import { MOBILE_ROW_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileEmptyState } from '../brand';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from '../mobileProjects';

export function MobileTimelapseProjects({ onOpen }: { onOpen: (projectKey: string) => void }) {
  const query = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });

  if (query.isLoading) return <MobileEmptyState title="Loading projects…" />;
  if (query.isError) return <MobileEmptyState title="Couldn't load projects." />;
  const projects = query.data ?? [];
  if (projects.length === 0) {
    return <MobileEmptyState title="No projects registered." detail="Register a project on the dashboard to see its timelapse." />;
  }

  return (
    <div data-component="mobile-timelapse-projects">
      <p className="px-4 pt-3 text-xs text-muted-foreground">Codebase timelapse</p>
      <ul className="divide-y divide-border">
        {projects.map((project) => (
          <li key={project.key}>
            <button type="button" onClick={() => onOpen(project.key)} className={MOBILE_ROW_CLASS}>
              <span className="min-w-0">
                <span className={MOBILE_ROW_TITLE_CLASS}>{project.name ?? project.key}</span>
                <span className={`${MOBILE_ROW_META_CLASS} font-mono`}>{project.key}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
