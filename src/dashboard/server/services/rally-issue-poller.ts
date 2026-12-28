/**
 * Rally issue poller for the dashboard read model, the same shape as `jira-issue-poller.ts`.
 *
 * Reads the open issues of every project with a `rally_project`, or of the one
 * RALLY_PROJECT when no project has one. A failing project is logged and keeps
 * the rows it had (PAN-7396), and so does one that rests, which is not asked
 * unless a person wants to know (PAN-7684). Projects with the same
 * `rally_project` are read once (PAN-7807, `shared-tracker-poll.ts`).
 */
import { Effect } from 'effect';

import { formatRallyIssue } from './rally-issue-rows.js';
import { pollTrackerPlaces } from './shared-tracker-poll.js';
import type { getRallyConfig } from './tracker-config.js';

type RallyConfig = NonNullable<ReturnType<typeof getRallyConfig>>;
type RallyRow = ReturnType<typeof formatRallyIssue>;

/** `known`: the rows of the last poll. `leftOut`: the keys of the projects that rest. Rejects only when the one RALLY_PROJECT cannot be read. */
export async function fetchRallyDashboardIssues(config: RallyConfig, known: readonly RallyRow[] = []): Promise<{ rows: RallyRow[]; failures: unknown[]; leftOut: string[] }> {
  const { RallyTracker } = await import('../../../lib/tracker/rally.js');
  const { findProjectsByRallyProject } = await import('../../../lib/tracker/tracker-projects.js');
  const read = async (project: string | undefined, info: { id: string; name: string }): Promise<RallyRow[]> => {
    const tracker = new RallyTracker({ apiKey: config.apiKey, server: config.server, workspace: config.workspace, project });
    const issues = await Effect.runPromise(tracker.listIssues({ includeClosed: false, limit: 100 }));
    return issues.map((issue) => formatRallyIssue(issue, { ...info, color: '#00C7B1', icon: 'rally' }));
  };

  const projects = findProjectsByRallyProject();
  // RALLY_PROJECT belongs to no registered project.
  if (projects.length === 0) return { rows: await read(config.project, { id: 'rally-project', name: 'Rally' }), failures: [], leftOut: [] };

  return pollTrackerPlaces<RallyRow>({
    source: 'rally',
    projects,
    known,
    placeOf: ({ config: project }) => project.rally_project!,
    read: ({ key, config: project }) => read(project.rally_project, { id: `rally-${key}`, name: project.name }),
    onFailure: (key, message) => console.error(`[IssueDataService] Rally poll error for project ${key}:`, message),
  });
}
