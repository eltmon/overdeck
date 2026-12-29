/**
 * The registered project and the folder of one ticket (PAN-7807).
 *
 * Ask with the ticket's own id, never with its prefix: several projects can share a prefix, and each
 * ticket runs in one of them. These two are for reads, and null means "skip this ticket". A door that
 * starts, changes or deletes something calls `requireIssueProjectPath` (`issue-home.ts`), which
 * refuses with a text that says what to do.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { extractPrefix } from './issue-id.js';
import { getProjectSync, projectsForPrefix, resolveProjectFromIssueSync, type ProjectConfig } from './projects.js';
import { parseGitHubRepos } from './tracker-utils.js';

/** The config of the project that the ticket runs in, or null. */
export function issueProjectConfig(issueId: string): ProjectConfig | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  return resolved ? getProjectSync(resolved.projectKey) : null;
}

/**
 * The folder of the project that the ticket runs in. When no project claims the prefix, the checkout
 * of the `GITHUB_REPOS` repository with that prefix. Null otherwise.
 */
export function issueProjectPath(issueId: string): string | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (resolved) return resolved.projectPath;
  const prefix = extractPrefix(issueId)?.toUpperCase();
  if (!prefix || projectsForPrefix(prefix).length > 0) return null;
  const projects = join(homedir(), 'Projects');
  return parseGitHubRepos()
    .filter((entry) => entry.prefix === prefix)
    .flatMap(({ owner, repo }) => [join(projects, repo), join(projects, repo.replace(/-cli$/, '')), join(projects, owner, repo)])
    .find((path) => existsSync(path)) ?? null;
}
