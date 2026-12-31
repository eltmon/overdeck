import { extractPrefix } from './issue-id.js';
import { getIssuePrefix, loadProjectsConfigSync, resolveProjectFromIssueSync, type ProjectConfig, type ResolvedProject } from './projects.js';
import { prefixSharers, projectsPrefixIndex } from './projects-lookup-cache.js';
import type { TrackerType } from './tracker/interface.js';

/**
 * PAN-4264: the project's tracker, or null when projects.yaml gives no way to
 * resolve one (no `tracker`, `rally_project`, `github_repo`, `issues_repo`,
 * `issue_prefix` or `gitlab_repo`). Membership refresh skips such projects instead of failing
 * on every refresh.
 */
export function tryResolveProjectTrackerType(project: ProjectConfig): TrackerType | null {
  if (project.tracker) return project.tracker;
  if (project.rally_project) return 'rally';
  if (project.github_repo || project.issues_repo) return 'github';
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
  const repo = project.issues_repo || project.github_repo;
  if (!repo || named === null || named === 'jira' || ticketTrackerOutsideGitHub(project)) return null;
  return { tracker: named, repo };
}

/** The contradiction and both ways out, in one sentence. */
export function trackerConflictSentence(key: string, conflict: { tracker: 'linear' | 'rally'; repo: string }): string {
  const name = conflict.tracker === 'linear' ? 'Linear' : 'Rally';
  return `${key} names ${name} as its tracker, but Overdeck reads its issues from GitHub (${conflict.repo}): set \`tracker: github\` if the issues are on GitHub, or \`status_owner: tracker\` if the tickets are in ${name}.`;
}

/** Where the issues of a project are read, or null for a tracker that has no list here. */
export function issueTrackerOf(config: ProjectConfig): 'github' | 'linear' | 'rally' | 'jira' | null {
  const tracker = (config.github_repo || config.issues_repo) && ticketTrackerOutsideGitHub(config) === null ? 'github' : tryResolveProjectTrackerType(config);
  return tracker === 'github' || tracker === 'linear' || tracker === 'rally' || tracker === 'jira' ? tracker : null;
}

/**
 * PAN-7807: what a prefix says about its tickets, whichever project a ticket runs in. The facts of
 * its tracker (type, site, Rally project) come from the first project that names a tracker outside
 * GitHub, else from the first one. The tracker owns the status when any of them says so.
 */
export interface PrefixFacts {
  key: string;
  project: ProjectConfig;
  /** Every project that claims the prefix, in registry order. */
  claimants: ReadonlyArray<{ key: string; project: ProjectConfig }>;
  statusOwner: 'overdeck' | 'tracker';
}

export function prefixFacts(projects: Record<string, ProjectConfig> | undefined, prefix: string): PrefixFacts | null {
  if (!projects) return null;
  const wanted = prefix.toUpperCase();
  const only = projectsPrefixIndex(projects, getIssuePrefix).get(wanted);
  const claimants = prefixSharers(projects, getIssuePrefix).get(wanted) ?? (only ? [only] : []);
  if (claimants.length === 0) return null;
  const named = claimants.find(({ project }) => ticketTrackerOutsideGitHub(project) !== null
    || (namedWorkflowTracker(project) !== null && !project.github_repo));
  const { key, project } = named ?? claimants[0]!;
  return {
    key, project, claimants,
    statusOwner: claimants.some((claimant) => claimant.project.status_owner === 'tracker') ? 'tracker' : 'overdeck',
  };
}

/** What the prefix of an issue ID says about its tracker (PAN-7807), or null when no project claims it. */
export function prefixFactsForIssue(issueId: string): PrefixFacts | null {
  const prefix = extractPrefix(issueId);
  if (!prefix) return null;
  try {
    return prefixFacts(loadProjectsConfigSync().projects, prefix);
  } catch {
    return null; // ignore config errors
  }
}

/** PAN-7807: the home of a ticket whose prefix several projects share, null without one; undefined when they do not share it. */
export function homeOfSharedTicket(issueId: string): ResolvedProject | null | undefined {
  const facts = prefixFactsForIssue(issueId);
  return facts && facts.claimants.length > 1 ? resolveProjectFromIssueSync(issueId) : undefined;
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
