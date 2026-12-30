/**
 * The GitHub repositories of each registered project, for the reader of the
 * GitHub state and for the decision how often each is checked (PAN-7680). Both
 * use this one mapping. Reads git config only.
 */
import { gitHubLocalStateForDisplay } from '../../../lib/github-state/local-state.js';
import { gitHubListingPaths, gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { shouldListPullRequests } from '../../../lib/overdeck/pr-cache-policy.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { projectStaysLocal } from '../../../lib/projects/stays-local.js';

/** The last answer of `projectRepositories`, which the pulse needs before its first question. */
let lastRepositories: ReadonlyMap<string, readonly string[]> = new Map();

/**
 * PAN-8099: GitHub said for every repository of the project that the `gh` user cannot push. Anything not
 * known counts as their own. Answers from what is held, also what was saved before the last start.
 */
export function isProjectOfOthers(key: string): boolean {
  const repositories = lastRepositories.get(key) ?? [];
  const local = gitHubLocalStateForDisplay();
  return repositories.length > 0 && repositories.every((repository) => local?.defaultBranch(repository)?.value.canPush === false);
}

/**
 * Registry key to `owner/name`s: the repositories whose PRs the dashboard shows,
 * and the project's `github_repo`, which its merge gate and CI read. A project
 * without a GitHub repository has an empty list.
 */
export async function projectRepositories(): Promise<Map<string, string[]>> {
  const projects = await listProjectsAsync();
  const repositories = new Map(await Promise.all(projects.map(async ({ key, config }): Promise<[string, string[]]> => {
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
  lastRepositories = repositories;
  return repositories;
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
