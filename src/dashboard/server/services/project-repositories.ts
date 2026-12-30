/**
 * The GitHub repositories of each registered project, for the reader of the
 * GitHub state and for the decision how often each is checked (PAN-7680). Both
 * use this one mapping. Reads git config only.
 */
import { gitHubListingPaths, gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { shouldListPullRequests } from '../../../lib/overdeck/pr-cache-policy.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { hasOwnTicketsRepository, ticketsRepositoryOf } from '../../../lib/projects/issues-repo.js';
import { projectStaysLocal } from '../../../lib/projects/stays-local.js';

/**
 * Registry key to `owner/name`s: the repositories whose PRs the dashboard shows,
 * and the project's `github_repo`, which its merge gate and CI read. A project
 * without a GitHub repository has an empty list.
 */
export async function projectCodeRepositories(): Promise<Map<string, string[]>> {
  const projects = await listProjectsAsync();
  return new Map(await Promise.all(projects.map(async ({ key, config }): Promise<[string, string[]]> => {
    if (projectStaysLocal(config)) return [key, []]; // PAN-8021: nothing asks for its pull requests or CI.
    const listed = await Promise.all(gitHubListingPaths(config.path, config).map(async (path) => {
      try {
        return await shouldListPullRequests(path) ? await gitHubRepoForListing(path) : null;
      } catch {
        return null; // Git failed here; the next look asks again.
      }
    }));
    const names = new Map<string, string>();
    for (const name of [...listed, config.github_repo]) {
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return [key, [...names.values()]];
  })));
}

/**
 * Those of {@link projectCodeRepositories}, and the repository that has only the tickets of the project (PAN-8020). For
 * what is about pull requests, checks or the main branch ask the other one: an equal branch name here means nothing.
 */
export async function projectRepositories(): Promise<Map<string, string[]>> {
  const [code, projects] = await Promise.all([projectCodeRepositories(), listProjectsAsync()]);
  for (const { key, config } of projects) {
    const tickets = hasOwnTicketsRepository(config) && !projectStaysLocal(config) ? ticketsRepositoryOf(config) : null;
    const names = code.get(key);
    const name = tickets && `${tickets.owner}/${tickets.repo}`;
    if (name && names && !names.some((other) => other.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return code;
}

/** PAN-7746: every checkout answered and none names a GitHub repository. False when git failed. */
export async function lacksGitHubRepository(config: ProjectConfig): Promise<boolean> {
  if (config.github_repo) return false;
  try {
    const names = await Promise.all(gitHubListingPaths(config.path, config).map(async (path) =>
      (await shouldListPullRequests(path) ? gitHubRepoForListing(path) : null)));
    return names.every((name) => name === null);
  } catch {
    return false;
  }
}
