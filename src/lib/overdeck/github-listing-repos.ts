/**
 * Which GitHub repository a checkout's PR listing reads (PAN-6813).
 *
 * `gh pr list` with only a cwd picks the repository from the git remotes. In a
 * fork checkout with an `upstream` remote and no `gh repo set-default` it
 * picks the parent, so the listing held the upstream's PRs and none of the
 * project's. Every listing in `pr-listing.ts` passes the answer as `--repo`.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createSettledTtlPromiseCache } from '../concurrency.js';
import { findProjectByPath } from '../projects.js';
import { githubRepoFromRemoteUrl } from '../projects/infer-tracker.js';

const execFileAsync = promisify(execFile);

/** How long a checkout's origin repository is trusted. */
const ORIGIN_REPO_TTL_MS = 10 * 60_000;

/** `git remote get-url` exits 2 when the named remote does not exist. */
const NO_SUCH_REMOTE_EXIT_CODE = 2;

const cachedOriginRepo = createSettledTtlPromiseCache<string, string | null>(ORIGIN_REPO_TTL_MS);

/**
 * The `owner/repo` of a checkout's `origin`; null when it has no `origin` or
 * the remote is not on github.com. Rejects (and caches nothing) when git
 * itself fails, so a transient failure never reads as "no origin".
 */
function readOriginRepo(checkout: string): Promise<string | null> {
  return cachedOriginRepo(checkout, async () => {
    try {
      const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: checkout, timeout: 5_000 });
      return githubRepoFromRemoteUrl(stdout);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === NO_SUCH_REMOTE_EXIT_CODE) return null;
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
