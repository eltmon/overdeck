/**
 * Rally's part of the pipeline-membership gather (PAN-6605). One listing covers all of Rally's id
 * types, but it is bounded, so an issue with work in progress can be missing from it. The gather
 * reads each such issue by itself.
 */
import { Effect } from 'effect';

import { withConcurrencyLimit } from './concurrency.js';
import type { ProjectConfig } from './projects.js';
import { createRallyTracker, createRallyTrackerForIssue } from './tracker/factory.js';
import type { Issue } from './tracker/interface.js';

export interface ProjectTrackerIssueRow {
  issueId: string;
  state: 'open' | 'closed';
  labels: string[];
}

const UNLISTED_READ_LIMIT = 5;

export function listRallyIssues(project: ProjectConfig): Promise<Issue[]> {
  return Effect.runPromise(createRallyTracker(project.rally_project).listIssues({ includeClosed: true }));
}

export async function readRallyIssue(issueId: string): Promise<ProjectTrackerIssueRow> {
  const issue = await Effect.runPromise(createRallyTrackerForIssue(issueId).getIssue(issueId));
  return { issueId, state: issue.state === 'closed' ? 'closed' : 'open', labels: issue.labels };
}

/** The rows that could be read. An issue whose read fails has no row, so its state stays unknown. */
export async function readUnlistedIssues(
  issueIds: readonly string[],
  read: (issueId: string) => Promise<ProjectTrackerIssueRow>,
): Promise<ProjectTrackerIssueRow[]> {
  const rows = await withConcurrencyLimit(issueIds.map((issueId) => () => read(issueId).catch((error: unknown) => {
    console.warn(`[pipeline-membership] Could not read ${issueId} from Rally: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  })), UNLISTED_READ_LIMIT);
  return rows.filter((row) => row !== null);
}
