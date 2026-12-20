/**
 * PAN-6887: issues a person creates from the dashboard, in the project's own
 * tracker.
 *
 * `createProjectIssue` sends exactly one create request and never retries: a
 * failed call may still have created the issue, so a person decides. The
 * created issue goes straight into the issue service, because a Linear poll
 * reads only the active cycle and would not return it.
 *
 * Issue text is private: logs carry the project key and the outcome only.
 */
import type { CreateProjectIssueResponse } from '@overdeck/contracts';

import { getProjectSync } from '../../../lib/projects.js';
import { issueIdFromTrackerIssue } from '../../../lib/tracker/issue-id.js';
import type { Issue } from '../../../lib/tracker/interface.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { createTrackerIssue, resolveProjectTracker, type ProjectTrackerResolution } from './project-tracker.js';

type UnusableTrackerReason = Extract<ProjectTrackerResolution, { ok: false }>['reason'];

export type CreateProjectIssueResult =
  | { kind: 'created'; response: CreateProjectIssueResponse }
  | { kind: 'unknown-project' }
  | { kind: 'unusable-tracker'; reason: UnusableTrackerReason }
  | { kind: 'failed'; definitive: boolean; message: string };

export interface CreateProjectIssueDeps {
  getProject: typeof getProjectSync;
  resolveTracker: typeof resolveProjectTracker;
  createIssue: typeof createTrackerIssue;
  addCreatedIssue(issue: Issue, issueId: string): void;
  log(line: string): void;
}

const liveCreateDeps: CreateProjectIssueDeps = {
  getProject: getProjectSync,
  resolveTracker: resolveProjectTracker,
  createIssue: createTrackerIssue,
  addCreatedIssue: (issue, issueId) => getSharedIssueService().addCreatedIssue(issue, issueId),
  log: (line) => console.error(line),
};

export async function createProjectIssue(
  projectKey: string,
  input: { title: string; description?: string },
  overrides: Partial<CreateProjectIssueDeps> = {},
): Promise<CreateProjectIssueResult> {
  const deps = { ...liveCreateDeps, ...overrides };
  const project = deps.getProject(projectKey);
  if (!project) return { kind: 'unknown-project' };
  const resolved = deps.resolveTracker(projectKey, project);
  if (!resolved.ok) return { kind: 'unusable-tracker', reason: resolved.reason };

  const result = await deps.createIssue(resolved.tracker, { ...input, ...(resolved.team ? { team: resolved.team } : {}) });
  if (!result.ok) {
    deps.log(`[project-issues] create failed for ${projectKey}: ${result.definitive ? 'definitive' : 'uncertain'}`);
    return { kind: 'failed', definitive: result.definitive, message: result.message };
  }
  const issueId = issueIdFromTrackerIssue(result.issue, resolved.type, resolved.prefix);
  deps.addCreatedIssue(result.issue, issueId);
  return { kind: 'created', response: { issueId, url: result.issue.url } };
}
