/**
 * Rally issue poller for the dashboard read model, the same shape as `jira-issue-poller.ts`.
 *
 * Reads the open issues of every project with a `rally_project`, or of the one
 * RALLY_PROJECT when no project has one. A failing project is logged and keeps
 * the rows it had (PAN-7396), and so does one that rests, which is not asked
 * unless a person wants to know (PAN-7684).
 */
import { Effect } from 'effect';

import { isDeliberate } from '../../../lib/network/network-call.js';
import { isProjectResting } from '../../../lib/projects/resting.js';
import { formatRallyIssue } from './rally-issue-rows.js';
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

  const failures: unknown[] = [];
  const leftOut: string[] = [];
  const perProject = await Promise.all(projects.map(async ({ key, config: project }) => {
    const id = `rally-${key}`;
    const keep = () => known.filter((row) => row.project?.id === id);
    if (isProjectResting(key) && !isDeliberate()) {
      leftOut.push(key);
      return keep();
    }
    try {
      return await read(project.rally_project, { id, name: project.name });
    } catch (error) {
      console.error(`[IssueDataService] Rally poll error for project ${key}:`, error instanceof Error ? error.message : String(error));
      failures.push(error);
      return keep();
    }
  }));
  return { rows: perProject.flat(), failures, leftOut };
}
