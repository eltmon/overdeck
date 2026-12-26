// PAN-1999 FR-17: the /backlog page ranks one project at a time. This picker
// lists the registered projects and keeps the chosen key in the URL as
// ?project=<key> (other params kept), so a reload or a shared link opens the
// same project's backlog.
import { useQuery } from '@tanstack/react-query';
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState';

export interface BacklogProjectPickerProps {
  /** The selected project key; null while the dashboard project is not yet known. */
  value: string | null;
  onChange: (projectKey: string) => void;
}

/** Write ?project=<key> into the current URL without a navigation. */
export function writeBacklogProjectParam(projectKey: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set('project', projectKey);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/** The ?project= key of the current URL, or null. */
export function readBacklogProjectParam(): string | null {
  return new URLSearchParams(window.location.search).get('project') || null;
}

export function BacklogProjectPicker({ value, onChange }: BacklogProjectPickerProps) {
  const { data: projects = [] } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  return (
    <select
      aria-label="Project"
      data-testid="backlog-project-picker"
      value={value ?? ''}
      onChange={(event) => {
        const key = event.target.value;
        if (!key) return;
        writeBacklogProjectParam(key);
        onChange(key);
      }}
      className="rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[12px] text-foreground"
    >
      {value === null && <option value="">Project…</option>}
      {projects.map((project) => (
        <option key={project.key} value={project.key}>{project.name ?? project.key}</option>
      ))}
    </select>
  );
}
