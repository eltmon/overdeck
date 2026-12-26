/**
 * Which GitHub repository a checkout's PR listing reads (PAN-6813).
 *
 * `gh pr list` with only a cwd picks the repository from the git remotes. In a
 * fork checkout with an `upstream` remote and no `gh repo set-default` it
 * picks the parent, so the listing held the upstream's PRs and none of the
 * project's. Every listing in `pr-listing.ts` passes the answer as `--repo`.
 *
 * It also answers the reverse question for cache invalidation (PAN-6816):
 * which checkouts' listings hold a project's, or a repository's, PRs.
 */
import { backgroundExecFile } from '../background-exec.js';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import { findProjectByPath, listProjectsAsync, type ProjectConfig } from '../projects.js';
import { githubRepoFromRemoteUrl } from '../projects/infer-tracker.js';

/** How long a checkout's origin repository is trusted. */
const ORIGIN_REPO_TTL_MS = 10 * 60_000;

/** `git remote get-url` exits 2 when the named remote does not exist; before git 2.30 it exited 128. */
function isNoSuchRemote(error: unknown): boolean {
  const { code, stderr } = (error ?? {}) as { code?: unknown; stderr?: unknown };
  return code === 2 || (typeof stderr === 'string' && stderr.includes('No such remote'));
}

const cachedOriginRepo = createSettledTtlPromiseCache<string, string | null>(ORIGIN_REPO_TTL_MS);

/**
 * The `owner/repo` of a checkout's `origin`; null when it has no `origin` or
 * the remote is not on github.com. Rejects (and caches nothing) when git
 * itself fails, so a transient failure never reads as "no origin".
 */
function readOriginRepo(checkout: string): Promise<string | null> {
  return cachedOriginRepo(checkout, async () => {
    try {
      const { stdout } = await backgroundExecFile('git', ['remote', 'get-url', 'origin'], { cwd: checkout, timeout: 5_000 });
      return githubRepoFromRemoteUrl(stdout);
    } catch (error) {
      if (isNoSuchRemote(error)) return null;
      throw error;
    }
  });
}

/**
 * The `owner/repo` whose PRs `checkout`'s listing holds, or null to let `gh`
 * choose. A single-repo project reads its configured `github_repo`, the
 * repository the merge gate reads. A polyrepo member reads its own `origin`:
 * the project's one `github_repo` names at most one of its members.
 */
export async function gitHubRepoForListing(checkout: string): Promise<string | null> {
  const project = findProjectByPath(checkout);
  if (project?.github_repo && project.workspace?.type !== 'polyrepo') return project.github_repo;
  return readOriginRepo(checkout);
}

/** False when the checkout names no GitHub repository, so a listing that failed hides no pull request (PAN-7396). */
export async function mayHoldGitHubPullRequests(checkout: string): Promise<boolean> {
  return gitHubRepoForListing(checkout).then((repository) => repository !== null, () => true);
}

/**
 * The checkouts whose GitHub listings a project's PRs are read from, with the
 * project rooted at `projectPath`: a polyrepo project's GitHub member repos,
 * read-only ones included because the derived issue state reads those too, and
 * never its wrapper root; otherwise `projectPath` itself.
 */
export function gitHubListingPaths(projectPath: string, config: ProjectConfig | null | undefined): string[] {
  if (config?.workspace?.type !== 'polyrepo') return [projectPath];
  // Only the paths are read, so any issue id does.
  return resolveConfiguredRepos(config.name ?? '', projectPath, config, 'listing-0')
    .filter((repo) => repo.forge === 'github' && repo.repoPath !== projectPath)
    .map((repo) => repo.repoPath);
}

/**
 * The polyrepo member checkouts whose listing reads `repoFullName`. The config
 * names no member's GitHub repository, so each member's `origin` answers. A
 * member whose origin cannot be read is skipped; its listing expires by TTL.
 */
export async function polyrepoMemberPathsForRepo(repoFullName: string): Promise<string[]> {
  const wanted = repoFullName.toLowerCase();
  const members = (await listProjectsAsync())
    .filter(({ config }) => config.workspace?.type === 'polyrepo')
    .flatMap(({ config }) => gitHubListingPaths(config.path, config));
  const repos = await Promise.all(members.map((path) => readOriginRepo(path).catch(() => null)));
  return members.filter((_, index) => repos[index]?.toLowerCase() === wanted);
}
