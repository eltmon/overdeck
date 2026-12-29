/**
 * Jira issue poller for the dashboard read model (PAN-5152, FR-4).
 *
 * Reads the open issues of every `tracker: jira` project and formats them
 * as dashboard rows, the same shape the Rally poller produces. A failing
 * project is logged and keeps the rows it had, so the other projects' rows
 * still arrive and an outage removes nothing (PAN-7396).
 * So does a project that rests: it is asked only when a person wants to know (PAN-7684).
 * Projects that share a prefix are read once (PAN-7807, `shared-tracker-poll.ts`).
 * IssueDataService calls this on the Rally cadence (polling, not webhooks).
 */

import { Effect } from 'effect';
import type { Issue } from '../../../lib/tracker/interface.js';
import { createJiraTrackerForProject } from '../../../lib/tracker/factory.js';
import { findJiraProjectsAsync } from '../../../lib/tracker/tracker-projects.js';
import { displayStatusForCanonical } from './issue-status-mapping.js';
import { pollTrackerPlaces } from './shared-tracker-poll.js';

/** Format a Jira tracker Issue as a dashboard row. */
export function formatJiraIssue(issue: Issue, project: { key: string; name: string }): Record<string, unknown> {
  const canonical = issue.canonicalState ?? 'todo';
  return {
    id: `jira-${issue.id}`,
    identifier: issue.ref,
    title: issue.title,
    description: issue.description,
    status: displayStatusForCanonical(canonical),
    canonicalStatus: canonical,
    state: canonical,
    rawTrackerState: issue.rawState,
    priority: issue.priority ?? 3,
    assignee: issue.assignee ? { name: issue.assignee } : undefined,
    labels: issue.labels,
    url: issue.url,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    parentRef: issue.parentRef,
    artifactType: issue.artifactType,
    project: { id: `jira-${project.key}`, name: project.name, color: '#2684FF', icon: 'jira' },
    source: 'jira',
  };
}

type JiraRow = Record<string, unknown>;

/** Read and format the open issues of every `tracker: jira` project, each prefix once. `known`: the rows of the last poll. `leftOut`: the keys of the projects that rest. */
export async function fetchJiraDashboardIssues(known: readonly JiraRow[] = []): Promise<{ rows: JiraRow[]; failures: unknown[]; leftOut: string[] }> {
  return pollTrackerPlaces<JiraRow>({
    source: 'jira',
    known,
    projects: await findJiraProjectsAsync(),
    placeOf: ({ key, config }) => config.issue_prefix?.toUpperCase() ?? key,
    read: async ({ key, config }) => {
      const issues = await Effect.runPromise(createJiraTrackerForProject(key, config).listIssues({ includeClosed: false, limit: 100 }));
      return issues.map((issue) => formatJiraIssue(issue, { key, name: config.name }));
    },
    onFailure: (key, message) => console.warn(`[jira-poll] ${key}: ${message}`),
  });
}
