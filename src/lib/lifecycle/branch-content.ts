/**
 * PAN-7453: whether everything on a pushed branch came in with a merged pull
 * request of the issue, although no pull request holds its commits: a second
 * attempt, a work-in-progress copy.
 *
 * GitHub merges a pull request as one new commit, so git calls the commits of
 * such a branch unmerged, by id and by patch. The comparison is with the last
 * commit of the pull request, not with main: main goes on changing the same
 * lines, and then a finished branch would look unfinished for good.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { throughGitDoor } from '../network/git-network.js';

const execFileAsync = promisify(execFile);

/**
 * Merging `tip` into the last commit of one of the pull requests changes nothing. A conflict is false.
 * Throws when the remote cannot be read. Fetches missing commits by id and writes no ref.
 */
export async function branchContentIsMerged(repoPath: string, tip: string, pullRequests: readonly number[]): Promise<boolean> {
  if (pullRequests.length === 0) return false;
  const env = await hostGitEnv(repoPath);
  const git = async (args: string[]) => (await execFileAsync('git', args, { cwd: repoPath, timeout: 60_000, ...(env ? { env } : {}) })).stdout;
  const remote = (args: string[]) => throughGitDoor(repoPath, args, () => git(args));

  const refs = await remote(['ls-remote', 'origin', ...pullRequests.map((number) => `refs/pull/${number}/head`)]);
  const heads = refs.split('\n').flatMap((line) => line.split(/\s+/)[0] || []);
  const missing: string[] = [];
  for (const commit of [tip, ...heads]) {
    if (!await git(['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false)) missing.push(commit);
  }
  if (missing.length > 0) await remote(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...missing]);
  for (const head of heads) {
    // The rule of `isStrikeBranchMerged`, whose module imports the agents and would close an import cycle here.
    const merged = await git(['merge-tree', '--write-tree', head, tip]).catch(() => ''); // exits 1 on a conflict
    if (merged && merged.split('\n')[0] === (await git(['rev-parse', `${head}^{tree}`])).trim()) return true;
  }
  return false;
}
