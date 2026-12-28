import { getIssuePrefix, type ProjectConfig } from './projects.js';
import type { TrackerType } from './tracker/interface.js';

/**
 * PAN-4264: the project's tracker, or null when projects.yaml gives no way to
 * resolve one (no `tracker`, `rally_project`, `github_repo`, `issue_prefix` or
 * `gitlab_repo`). Membership refresh skips such projects instead of failing
 * on every refresh.
 */
export function tryResolveProjectTrackerType(project: ProjectConfig): TrackerType | null {
  if (project.tracker) return project.tracker;
  if (project.rally_project) return 'rally';
  if (project.github_repo) return 'github';
  if (getIssuePrefix(project)) return 'linear';
  if (project.gitlab_repo) return 'gitlab';
  return null;
}

/**
 * PAN-6887: every issue prefix of a project, upper-case and without duplicates:
 * `issue_prefix`, then `issue_prefixes`, else the prefix derived from the key,
 * as `projectsPrefixIndex` does.
 */
export function projectIssuePrefixes(key: string, project: ProjectConfig): string[] {
  const configured = [getIssuePrefix(project), ...(project.issue_prefixes ?? [])]
    .flatMap((prefix) => (typeof prefix === 'string' && prefix.trim() ? [prefix.trim().toUpperCase()] : []));
  return configured.length > 0 ? [...new Set(configured)] : [key.toUpperCase().replace(/-/g, '')];
}

/**
 * PAN-6605: the prefixes whose issues pipeline membership reads, upper-case and
 * without duplicates; empty when it cannot read the project. A GitHub project
 * builds its ids as `<issue_prefix>-<number>`, so its `issue_prefixes` do not count.
 */
export function membershipIssuePrefixes(project: ProjectConfig): string[] {
  const tracker = tryResolveProjectTrackerType(project);
  if (tracker === null) return [];
  return [...new Set([getIssuePrefix(project), ...(tracker === 'github' ? [] : project.issue_prefixes ?? [])]
    .flatMap((prefix) => (prefix?.trim() ? [prefix.trim().toUpperCase()] : [])))];
}

/**
 * PAN-6887: whether only an issue prefix makes this project resolve to Linear.
 * Such a project may keep its issues on GitHub, so a person can connect it. A
 * multi-repo root is left out: one tracker cannot be read from several remotes.
 */
export function isPrefixOnlyProject(project: ProjectConfig): boolean {
  return tryResolveProjectTrackerType(project) === 'linear'
    && !project.tracker
    && !project.gitlab_repo
    && project.workspace?.type !== 'polyrepo';
}

export type WorkflowTracker = 'jira' | 'linear' | 'rally';

/** The tracker with its own ticket workflow that a project names, wherever its code lives. */
export function namedWorkflowTracker(project: ProjectConfig): WorkflowTracker | null {
  const named = project.tracker ?? (project.rally_project ? 'rally' : undefined);
  return named === 'jira' || named === 'linear' || named === 'rally' ? named : null;
}

/**
 * The tracker that holds a project's tickets although its code may be on
 * GitHub, or null when `github_repo` decides. `tracker: jira` always does
 * (PAN-5152). Linear and Rally do once the project says `status_owner: tracker`
 * (PAN-7293): there are projects with `tracker: linear` and a `github_repo`
 * whose issues are on GitHub (PAN-2449), and only the setting tells them apart.
 */
export function ticketTrackerOutsideGitHub(project: ProjectConfig): WorkflowTracker | null {
  const named = namedWorkflowTracker(project);
  return named === 'jira' || project.status_owner === 'tracker' ? named : null;
}

/**
 * PAN-7293: the project names Linear or Rally, but its issue ids are read as
 * issues of `github_repo`, because nothing says that the tickets are elsewhere.
 * Reads stay that way (there are such projects with their issues on GitHub);
 * a write asks `githubIssueWriteRefusal` (tracker/github-issue-write.ts) first.
 */
export function trackerConflict(project: ProjectConfig): { tracker: 'linear' | 'rally'; repo: string } | null {
  const named = namedWorkflowTracker(project);
  if (!project.github_repo || named === null || named === 'jira' || ticketTrackerOutsideGitHub(project)) return null;
  return { tracker: named, repo: project.github_repo };
}

/** The contradiction and both ways out, in one sentence. */
export function trackerConflictSentence(key: string, conflict: { tracker: 'linear' | 'rally'; repo: string }): string {
  const name = conflict.tracker === 'linear' ? 'Linear' : 'Rally';
  return `${key} names ${name} as its tracker, but Overdeck reads its issues from GitHub (${conflict.repo}): set \`tracker: github\` if the issues are on GitHub, or \`status_owner: tracker\` if the tickets are in ${name}.`;
}

/** Where the issues of a project are read, or null for a tracker that has no list here. */
export function issueTrackerOf(config: ProjectConfig): 'github' | 'linear' | 'rally' | 'jira' | null {
  const tracker = config.github_repo && ticketTrackerOutsideGitHub(config) === null ? 'github' : tryResolveProjectTrackerType(config);
  return tracker === 'github' || tracker === 'linear' || tracker === 'rally' || tracker === 'jira' ? tracker : null;
}

/**
 * PAN-7808: the tracker to show a person for this project, or null when
 * projects.yaml names none. Both resolvers answer `linear` for a bare
 * `issue_prefix`, so Linear needs a field that says Linear.
 */
export function namedIssueTracker(config: ProjectConfig): TrackerType | null {
  const tracker = issueTrackerOf(config) ?? tryResolveProjectTrackerType(config);
  if (tracker !== 'linear') return tracker;
  return config.tracker === 'linear' || (config as { linear_project?: string }).linear_project ? 'linear' : null;
}
