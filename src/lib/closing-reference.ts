/**
 * When a pull request's text may say "Closes #n" (PAN-8472).
 *
 * GitHub closes the issue when the merge reaches the default branch, and a
 * closed issue that the step after the merge expects open is reopened
 * (`merged-ticket-write.ts`). So the word is written only where GitHub Issues
 * is the tracker of the code repository, Overdeck owns the ticket's status, and
 * one pull request speaks for the whole issue. `pan strike` uses the narrow
 * check alone, because nothing else closes its issue.
 */
import { EPIC_LABEL } from './backlog/pickup.js';
import { splitProjectOf } from './projects/issues-repo.js';
import { inferProjectForge } from './project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from './projects.js';
import { trackerOwnsStatus } from './tracker/status-owner.js';
import { resolveGitHubIssue, type IssueResolution } from './tracker-utils.js';
import { hasRegisteredMembers } from './workspace-manager/issue-members.js';

/**
 * The GitHub issue number that a pull request of the project's code may close, or undefined.
 *
 * `resolveGitHubIssue` maps a prefix to a repo, not to a tracker: a project
 * with `github_repo` and `tracker: linear` (lexerra) resolves `LEX-12` to
 * `eltmon/lexerra#12`, an unrelated GitHub issue. A closing keyword is only
 * safe when the project's issues live in GitHub Issues (tracker unset or
 * `github`) and the id resolves to the project's own repo.
 */
export function closableGitHubIssue(config: ProjectConfig | null, github: IssueResolution): number | undefined {
  if (!config?.github_repo || !github.isGitHub) return undefined;
  if (config.tracker !== undefined && config.tracker !== 'github') return undefined;
  if (`${github.owner}/${github.repo}`.toLowerCase() !== config.github_repo.toLowerCase()) return undefined;
  return github.number;
}

function projectOf(issueId: string): ProjectConfig | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  return resolved ? getProjectSync(resolved.projectKey) : null;
}

/** The issue's number in its code repository on GitHub, or null, also when the registry cannot be read. Reads no tracker. */
export function codeRepositoryIssueNumber(issueId: string): number | null {
  try {
    const config = projectOf(issueId);
    if (config && inferProjectForge(config) === 'gitlab') return null;
    return closableGitHubIssue(config, resolveGitHubIssue(issueId)) ?? null;
  } catch {
    return null;
  }
}

/** The number that the finishing pull request may close. Any failed or missing answer is null. */
export async function closableIssueNumber(issueId: string): Promise<number | null> {
  try {
    const number = codeRepositoryIssueNumber(issueId);
    if (number === null || trackerOwnsStatus(issueId) || splitProjectOf(issueId) !== null) return null;
    // One pull request in one repository speaks for the whole issue only without member projects.
    if (hasRegisteredMembers(issueId) || (projectOf(issueId)?.workspace?.repos?.length ?? 0) > 1) return null;
    const { readIssueFromTracker } = await import('./overdeck/derived-issue-state.js');
    const issue = await readIssueFromTracker(issueId);
    // An epic stays open after its slices.
    if (!issue || issue.labels.some((label) => label.toLowerCase() === EPIC_LABEL)) return null;
    return number;
  } catch {
    return null;
  }
}
