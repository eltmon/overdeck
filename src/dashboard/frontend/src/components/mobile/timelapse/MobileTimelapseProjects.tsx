/**
 * `/m/timelapse`: the registered projects whose codebase timelapse the phone
 * can open (PAN-6709 FR-1). The list shares its query with the conversation
 * list and the issue sheet (D7).
 */
import { useQuery } from '@tanstack/react-query';

import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from '../mobileProjects';
import { phoneListPhase, PhoneListState, PhoneRow } from '../PhonePrimitives';

export function MobileTimelapseProjects({ onOpen }: { onOpen: (projectKey: string) => void }) {
  const query = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });

  const projects = query.data ?? [];
  const phase = phoneListPhase(query, projects.length);
  if (phase !== 'ready') {
    return (
      <PhoneListState
        phase={phase}
        loading="Loading projects…"
        empty={{ title: 'No projects registered.', detail: 'Register a project on the dashboard to see its timelapse.' }}
        error={{ title: "Couldn't load projects." }}
        retry="Load the projects again"
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }

  return (
    <div data-component="mobile-timelapse-projects">
      <p className="px-4 pt-3 text-xs text-muted-foreground">Codebase timelapse</p>
      <ul className="divide-y divide-border">
        {projects.map((project) => (
          <li key={project.key}>
            <PhoneRow title={project.name ?? project.key} meta={<span className="font-mono">{project.key}</span>} onOpen={() => onOpen(project.key)} />
          </li>
        ))}
      </ul>
    </div>
  );
}
