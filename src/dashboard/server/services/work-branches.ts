/**
 * PAN-7902: the branches of this computer whose pull requests the reader asks for in a repository with more than 1000
 * open ones (`lib/github-state/own-part.ts`). Reads git here only, and asks GitHub nothing.
 */
import { backgroundExecFile } from '../../../lib/background-exec.js';
import { gitWorktreeList } from '../../../lib/git/worktree-list.js';
import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import { gitHubListingPaths, gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { listProjectsAsync } from '../../../lib/projects.js';

/** The checkouts of the registered projects that hold this repository. One whose origin git cannot read is left out: it may be of any repository. */
async function checkoutsOf(repository: string): Promise<string[]> {
  const paths = [...new Set((await listProjectsAsync()).flatMap(({ config }) => gitHubListingPaths(config.path, config)))];
  const names = await Promise.all(paths.map((path) => gitHubRepoForListing(path).catch(() => null)));
  return paths.filter((_, at) => names[at]?.toLowerCase() === repository.toLowerCase());
}

/** Those that are checked out, then the local ones of the pipeline, newest commit first. */
async function branchesIn(checkout: string): Promise<{ checkedOut: string[]; pipeline: string[] }> {
  const [worktrees, { stdout }] = await Promise.all([
    gitWorktreeList(checkout),
    backgroundExecFile('git', ['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads'], { cwd: checkout, timeout: 15_000 }),
  ]);
  return {
    checkedOut: [...worktrees.matchAll(/^branch refs\/heads\/(.+)$/gm)].map(([, branch]) => branch!),
    pipeline: stdout.split('\n').filter(isPipelineBranch),
  };
}

/** The most important first, each once. Null when git failed for one of the checkouts. */
export async function workBranches(repository: string): Promise<readonly string[] | null> {
  try {
    const found = await Promise.all((await checkoutsOf(repository)).map(branchesIn));
    return [...new Set([...found.flatMap(({ checkedOut }) => checkedOut), ...found.flatMap(({ pipeline }) => pipeline)])];
  } catch (error) {
    console.warn(`[github-state] the branches of ${repository} could not be listed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
