/**
 * PAN-6887: issues a person creates from the dashboard, in the project's own
 * tracker.
 *
 * `createProjectIssue` sends exactly one create request and never retries: a
 * failed call may still have created the issue, so a person decides. The
 * created issue goes straight into the issue service, because a Linear poll
 * reads only the active cycle and would not return it.
 *
 * `readProjectIssueTracker` says what the dialog can do with the project's
 * tracker. It only reads: a prefix-only project gets an offer to use GitHub
 * Issues, never a silent switch, because its issues can be in Linear.
 * `connectProjectToGithub` writes that choice after a person made it.
 *
 * Issue text is private: logs carry the project key and the outcome only.
 */
import type { CreateProjectIssueResponse, ProjectIssueTrackerView } from '@overdeck/contracts';

import { extractPrefix } from '../../../lib/issue-id.js';
import { isPrefixOnlyProject, projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { connectPrefixOnlyProjectToGithub, githubRepoFromRemoteUrl, readOriginUrl } from '../../../lib/projects/infer-tracker.js';
import { getProjectSync, type ProjectConfig } from '../../../lib/projects.js';
import { issueIdFromTrackerIssue } from '../../../lib/tracker/issue-id.js';
import type { Issue } from '../../../lib/tracker/interface.js';
import { JiraTracker } from '../../../lib/tracker/jira.js';
import { resolveGitHubIssue } from '../../../lib/tracker-utils.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { getProjectPipelineMembership } from './pipeline-membership.js';
import { createTrackerIssue, projectTrackerType, resolveProjectTracker, type ProjectTrackerResolution } from './project-tracker.js';
import { getRallyConfig, initTrackerConfigCache } from './tracker-config.js';

type UsableTracker = Extract<ProjectTrackerResolution, { ok: true }>;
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

/** The rows tracker polls returned whose ID has one of `prefixes`. */
function polledIssues(prefixes: readonly string[]): Array<{ identifier: string; url?: unknown }> {
  return getSharedIssueService().getCachedTrackerIssues().filter((row) => {
    const prefix = typeof row?.identifier === 'string' ? extractPrefix(row.identifier) : null;
    return prefix !== null && prefixes.includes(prefix.toUpperCase());
  });
}

/**
 * The `owner/repo` this project can be connected to, or null. Offered only to a
 * prefix-only project with a github.com origin and no polled issue: one polled
 * issue proves that its current tracker works.
 */
async function githubOffer(projectKey: string, project: ProjectConfig): Promise<string | null> {
  if (!isPrefixOnlyProject(project) || polledIssues(projectIssuePrefixes(projectKey, project)).length > 0) return null;
  const origin = await readOriginUrl(project.path);
  return origin === null ? null : githubRepoFromRemoteUrl(origin);
}

/** The page where a person finds the project's issues, or null when it is unknown. */
function trackerIssuesUrl({ type, prefix, tracker }: UsableTracker): string | null {
  switch (type) {
    case 'github': {
      const repo = resolveGitHubIssue(`${prefix}-1`);
      return repo.isGitHub ? `https://github.com/${repo.owner}/${repo.repo}/issues` : null;
    }
    case 'linear': {
      // Only an issue URL names the Linear workspace.
      for (const { url } of polledIssues([prefix])) {
        const workspace = typeof url === 'string' ? /^https:\/\/linear\.app\/([^/]+)\/issue\//.exec(url)?.[1] : undefined;
        if (workspace) return `https://linear.app/${workspace}/team/${prefix}/all`;
      }
      return 'https://linear.app';
    }
    case 'jira':
      return tracker instanceof JiraTracker ? `${tracker.site}/browse/${prefix}` : null;
    case 'rally':
      return getRallyConfig()?.server ?? 'https://rally1.rallydev.com';
    case 'gitlab':
      return null;
  }
}

/** What the Start an issue dialog can do with the project's tracker; null for an unknown project. */
export async function readProjectIssueTracker(projectKey: string): Promise<ProjectIssueTrackerView | null> {
  const project = getProjectSync(projectKey);
  if (!project) return null;
  const githubRepo = await githubOffer(projectKey, project);
  if (githubRepo) return { status: 'suggest-github', githubRepo };
  const resolved = resolveProjectTracker(projectKey, project);
  if (resolved.ok) {
    return { status: 'ready', tracker: resolved.type, issuesUrl: trackerIssuesUrl(resolved) };
  }
  if (resolved.reason === 'unsupported-tracker') return { status: 'unsupported', tracker: 'gitlab' };
  return { status: 'unavailable', tracker: projectTrackerType(projectKey, project), reason: resolved.reason };
}

export type ConnectProjectResult =
  | { kind: 'connected'; view: ProjectIssueTrackerView }
  | { kind: 'unknown-project' }
  | { kind: 'not-offered' }
  | { kind: 'origin-changed' };

/**
 * Save the GitHub repository a person accepted for a prefix-only project and
 * start loading its issues. The repository always comes from the origin remote;
 * `seenRepo` only proves which one the person saw.
 */
export async function connectProjectToGithub(projectKey: string, seenRepo: string): Promise<ConnectProjectResult> {
  const project = getProjectSync(projectKey);
  if (!project) return { kind: 'unknown-project' };
  const githubRepo = await githubOffer(projectKey, project);
  if (!githubRepo) return { kind: 'not-offered' };
  if (githubRepo !== seenRepo) return { kind: 'origin-changed' };
  if (!await connectPrefixOnlyProjectToGithub(projectKey, githubRepo)) return { kind: 'not-offered' };

  // The poller reads its repositories from this cache, so refresh it before the poll.
  await initTrackerConfigCache();
  getProjectPipelineMembership.invalidate(project.path);
  // A full read of every repository: the answer does not wait for it.
  void getSharedIssueService().invalidateTracker('github').catch((error: unknown) => {
    console.warn(`[project-issues] GitHub poll after connecting ${projectKey} failed:`, error instanceof Error ? error.message : String(error));
  });
  const view = await readProjectIssueTracker(projectKey);
  return view ? { kind: 'connected', view } : { kind: 'unknown-project' };
}
