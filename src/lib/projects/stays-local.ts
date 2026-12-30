/**
 * `push_policy: never` (PAN-8021): the project stays on this computer.
 *
 * Every existing push door treats the value as `operator` (`push-policy.ts`), so
 * none of them can forget it. This module answers the second question, asked only
 * where such an issue goes on here instead of waiting for a person to push: its
 * review, merge and close-out compare with the local target branch.
 *
 * "The remote" is the Git remote of the repository and the pull request, check,
 * commit and Actions APIs of its forge. The issue API of a tracker is not the
 * remote, so a GitHub ticket of such a project is still read and written.
 *
 * A `projects.yaml` that cannot be read is never "stays local": the issue then
 * waits like an operator-push issue, and nothing pushes.
 */
import { findProjectByPath, getProjectSync, loadProjectsConfigSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';

export function projectStaysLocal(project: Pick<ProjectConfig, 'push_policy'> | null | undefined): boolean {
  return project?.push_policy === 'never';
}

/** Whether the home project of the issue stays local. False when `projects.yaml` cannot be read. */
export function issueStaysLocal(issueId: string): boolean {
  if (typeof issueId !== 'string' || issueId.trim() === '') return false;
  try {
    const home = resolveProjectFromIssueSync(issueId);
    return home !== null && projectStaysLocal(getProjectSync(home.projectKey));
  } catch {
    return false;
  }
}

/** Whether `folder` is in a registered project that stays local. */
export function folderStaysLocal(folder: string): boolean {
  try {
    return projectStaysLocal(findProjectByPath(folder));
  } catch {
    return false;
  }
}

/**
 * Why the issue cannot stay local although a project of it says `never`, or null: it has one repository
 * here, never several. `memberKeys` are the projects it is about to span.
 */
export function staysLocalUnsupported(issueId: string, memberKeys: readonly string[] = []): string | null {
  const home = resolveProjectFromIssueSync(issueId);
  const project = home ? getProjectSync(home.projectKey) : null;
  const members = [...new Set([...memberKeys, ...(readIssueMembersSync(issueId)?.members ?? []).map(({ key }) => key)])]
    .filter((key) => key !== home?.projectKey);
  const local = [home?.projectKey, ...members].find((key) => key !== undefined && projectStaysLocal(getProjectSync(key)));
  if (local === undefined) return null;
  if (members.length > 0) {
    return `${issueId.toUpperCase()} spans several projects, and project ${local} has push_policy: never. A project that stays on this computer can only have issues of its own.`;
  }
  return project?.workspace?.type === 'polyrepo' || (project?.workspace?.repos?.length ?? 0) > 1
    ? `Project ${local} has several repositories, and push_policy: never works with one repository only.`
    : null;
}

/** The ref an issue's branch is compared with: the local target of a stays-local issue, else what origin has. */
export function targetRefOf(issueId: string, targetBranch: string): string {
  return issueStaysLocal(issueId) ? `refs/heads/${targetBranch}` : `origin/${targetBranch}`;
}

/** Whether every registered project that names the repository `owner/name` stays local, and at least one does. */
export function staysLocalRepository(slug: string): boolean {
  const wanted = slug.toLowerCase();
  try {
    const owners = Object.values(loadProjectsConfigSync().projects ?? {})
      .filter((project) => [project.github_repo, project.gitlab_repo].some((name) => name?.toLowerCase() === wanted));
    return owners.length > 0 && owners.every(projectStaysLocal);
  } catch {
    return false;
  }
}
