import { inferProjectForge } from '../project-repos.js';
import { listProjectsAsync, type ProjectConfig } from '../projects.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { resolveGitLabRepoTarget } from '../overdeck/gitlab-http-client.js';
import { projectListingRepos } from '../overdeck/project-pr-listing.js';
import type { ReadySetRepo } from '../overdeck/ready-set.js';
import { createGitHubTicketSource } from './ticket-github-source.js';
import { createGitLabTicketSource } from './ticket-gitlab-source.js';
import type { TicketWorkSource } from './ticket-work-search.js';

export interface BuildTicketWorkSourcesDeps {
  projects?: () => Promise<Array<{ key: string; config: ProjectConfig }>>;
  githubSlug?: (repoPath: string) => Promise<string | null>;
  gitlabSlug?: (repoPath: string) => Promise<string | null>;
}

function failedGitHubSource(projectKey: string, repo: ReadySetRepo): TicketWorkSource {
  const message = `Cannot read the GitHub repository from the origin remote of ${repo.repoPath}`;
  const reject = (): Promise<never> => Promise.reject(new Error(message));
  return {
    projectKey,
    repoKey: repo.repoKey,
    forge: 'github',
    repository: repo.repoKey,
    candidatePullRequests: reject,
    pullRequestsForBranches: reject,
    remoteBranches: reject,
  };
}

export async function buildTicketWorkSources(deps: BuildTicketWorkSourcesDeps = {}): Promise<TicketWorkSource[]> {
  const projectsFn = deps.projects ?? listProjectsAsync;
  const githubSlugFn = deps.githubSlug ?? gitHubRepoForListing;
  const gitlabSlugFn =
    deps.gitlabSlug ?? ((repoPath: string) => resolveGitLabRepoTarget(repoPath).then((target) => target?.projectPath ?? null));

  const projects = await projectsFn();
  const sources: TicketWorkSource[] = [];
  const seen = new Set<string>();

  for (const { key: projectKey, config } of projects) {
    if (!config.github_repo && !config.gitlab_repo) continue;

    const repos = projectListingRepos(config.path, {
      projectConfig: () => config,
      forgeOf: () => inferProjectForge(config) ?? 'github',
    });

    for (const repo of repos) {
      if (repo.forge === 'github') {
        const slug =
          config.workspace?.type !== 'polyrepo' && config.github_repo ? config.github_repo : await githubSlugFn(repo.repoPath);
        const dedupeKey = slug ? `github:${slug.toLowerCase()}` : null;
        if (dedupeKey && seen.has(dedupeKey)) continue;
        if (dedupeKey) seen.add(dedupeKey);
        sources.push(
          slug
            ? createGitHubTicketSource({ projectKey, repoKey: repo.repoKey, repoPath: repo.repoPath, repository: slug })
            : failedGitHubSource(projectKey, repo),
        );
      } else if (repo.forge === 'gitlab') {
        const slug =
          config.workspace?.type !== 'polyrepo' && config.gitlab_repo ? config.gitlab_repo : await gitlabSlugFn(repo.repoPath);
        const dedupeKey = slug ? `gitlab:${slug.toLowerCase()}` : `gitlab-path:${repo.repoPath}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        sources.push(
          createGitLabTicketSource({ projectKey, repoKey: repo.repoKey, repoPath: repo.repoPath, repository: slug ?? repo.repoKey }),
        );
      }
    }
  }

  return sources;
}
