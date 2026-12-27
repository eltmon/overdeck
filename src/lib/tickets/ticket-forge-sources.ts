import { inferProjectForge } from '../project-repos.js';
import { listProjectsAsync, type ProjectConfig } from '../projects.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { resolveGitLabRepoTarget } from '../overdeck/gitlab-http-client.js';
import { projectListingRepos } from '../overdeck/project-pr-listing.js';
import type { ReadySetRepo } from '../overdeck/ready-set.js';
import { createGitHubTicketSource } from './ticket-github-source.js';
import { createGitLabTicketSource } from './ticket-gitlab-source.js';
import type { readRemoteBranches } from './ticket-remote-branches.js';
import type { TicketWorkSource } from './ticket-work-search.js';

export interface BuildTicketWorkSourcesDeps {
  projects?: () => Promise<Array<{ key: string; config: ProjectConfig }>>;
  githubSlug?: (repoPath: string) => Promise<string | null>;
  gitlabSlug?: (repoPath: string) => Promise<string | null>;
  /** How each source reads its branches; without it, fresh from the remote. */
  remoteBranches?: typeof readRemoteBranches;
}

function failedGitHubSource(projectKey: string, repo: ReadySetRepo, detail?: string | null): TicketWorkSource {
  const message = `Cannot read the GitHub repository from the origin remote of ${repo.repoPath}${detail ? `: ${detail}` : ''}`;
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

/** The first non-empty line of a rejection's message, so a multi-line git failure stays terse. */
function firstErrorLine(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.split('\n').find((line) => line.trim().length > 0) ?? raw;
}

export async function buildTicketWorkSources(deps: BuildTicketWorkSourcesDeps = {}): Promise<TicketWorkSource[]> {
  const projectsFn = deps.projects ?? listProjectsAsync;
  const githubSlugFn = deps.githubSlug ?? gitHubRepoForListing;
  const gitlabSlugFn =
    deps.gitlabSlug ?? ((repoPath: string) => resolveGitLabRepoTarget(repoPath).then((target) => target?.projectPath ?? null));

  const sourceDeps = { remoteBranches: deps.remoteBranches };

  const projects = await projectsFn();
  const sources: TicketWorkSource[] = [];
  const seen = new Map<string, TicketWorkSource>();
  // One source per repository, which remembers every project that names it.
  const share = (dedupeKey: string, projectKey: string): boolean => {
    const kept = seen.get(dedupeKey);
    if (!kept) return false;
    if (kept.projectKey !== projectKey) (kept.sharedProjectKeys ??= []).push(projectKey);
    return true;
  };

  for (const { key: projectKey, config } of projects) {
    if (!config.github_repo && !config.gitlab_repo) continue;

    const repos = projectListingRepos(config.path, {
      projectConfig: () => config,
      forgeOf: () => inferProjectForge(config) ?? 'github',
    });

    for (const repo of repos) {
      if (repo.forge === 'github') {
        let slug: string | null;
        let slugError: string | null = null;
        if (config.workspace?.type !== 'polyrepo' && config.github_repo) {
          slug = config.github_repo;
        } else {
          try {
            slug = await githubSlugFn(repo.repoPath);
          } catch (error) {
            // FR-6/D-12: a slug lookup that rejects (missing, corrupt or slow checkout) is
            // treated like a null slug, so it never takes down every other source's search.
            slug = null;
            slugError = firstErrorLine(error);
          }
        }
        const dedupeKey = slug ? `github:${slug.toLowerCase()}` : null;
        if (dedupeKey && share(dedupeKey, projectKey)) continue;
        const source = slug
          ? {
            ...createGitHubTicketSource({ projectKey, repoKey: repo.repoKey, repoPath: repo.repoPath, repository: slug }, sourceDeps),
            ...(repo.ciNone ? { ciNone: true } : {}),
          }
          : failedGitHubSource(projectKey, repo, slugError);
        if (dedupeKey) seen.set(dedupeKey, source);
        sources.push(source);
      } else if (repo.forge === 'gitlab') {
        let slug: string | null;
        if (config.workspace?.type !== 'polyrepo' && config.gitlab_repo) {
          slug = config.gitlab_repo;
        } else {
          try {
            slug = await gitlabSlugFn(repo.repoPath);
          } catch {
            slug = null;
          }
        }
        const dedupeKey = slug ? `gitlab:${slug.toLowerCase()}` : `gitlab-path:${repo.repoPath}`;
        if (share(dedupeKey, projectKey)) continue;
        const source = createGitLabTicketSource(
          { projectKey, repoKey: repo.repoKey, repoPath: repo.repoPath, repository: slug ?? repo.repoKey },
          sourceDeps,
        );
        seen.set(dedupeKey, source);
        sources.push(source);
      }
    }
  }

  return sources;
}
