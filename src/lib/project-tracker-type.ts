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
