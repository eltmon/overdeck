import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { runGh } from '../../lib/github-quota/run-gh.js';
import { gitHubRepoForListing } from '../../lib/overdeck/github-listing-repos.js';
import { ownRepositoryRows } from '../../lib/pr-head-repository.js';

const execAsync = promisify(exec);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The paths a single commit touched, read NUL-separated so odd filenames survive. */
async function pathsTouchedByCommit(sha: string, projectPath: string): Promise<string[]> {
  const { stdout } = await execAsync(`git show --name-only --format= -z ${shellQuote(sha)}`, {
    cwd: projectPath,
    encoding: 'utf-8',
    timeout: 10000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.split('\0').filter((path) => path.length > 0);
}

/**
 * PAN-3326: `git cherry` answers "was this patch applied?" (patch-id equivalence),
 * not "is this content present?". A commit whose content reached origin/main by a
 * different route — a squash of several branch commits, a re-application on
 * another base, or the same red-main fix landed twice under time pressure —
 * keeps showing as `+` forever, so the landing gate refuses a strike that has
 * nothing left to land and no future state can ever satisfy it.
 *
 * Ask the content question instead: over exactly the paths those commits touched,
 * does the branch tip still differ from origin/main? Restricting to the touched
 * paths is what keeps a branch that is merely far behind `main` from looking like
 * a huge unlanded change, and comparing the branch *tip* rather than each commit's
 * own tree is what lets a fix plus its fixups count as landed once main carries
 * the combined result.
 */
async function unlandedPaths(
  branchHead: string,
  commits: string[],
  projectPath: string,
): Promise<{ paths: string[]; touchedByCommit: Map<string, string[]> }> {
  const touchedByCommit = new Map<string, string[]>();
  const union = new Set<string>();
  for (const sha of commits) {
    const paths = await pathsTouchedByCommit(sha, projectPath);
    touchedByCommit.set(sha, paths);
    for (const path of paths) union.add(path);
  }
  // Commits that touch no path (empty commits) contribute no content to land.
  if (union.size === 0) return { paths: [], touchedByCommit };

  const pathArgs = [...union].map(shellQuote).join(' ');
  const { stdout } = await execAsync(
    `git diff --name-only -z ${shellQuote(branchHead)} origin/main -- ${pathArgs}`,
    { cwd: projectPath, encoding: 'utf-8', timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
  );
  return { paths: stdout.split('\0').filter((path) => path.length > 0), touchedByCommit };
}

/** Name the commits and paths believed unlanded so the next reader can re-check in one command. */
function describeUnlanded(
  unlandedPathList: string[],
  touchedByCommit: Map<string, string[]>,
): string {
  const unlandedSet = new Set(unlandedPathList);
  const lines: string[] = [];
  for (const [sha, paths] of touchedByCommit) {
    const guilty = paths.filter((path) => unlandedSet.has(path));
    if (guilty.length === 0) continue;
    const shown = guilty.slice(0, 5).join(', ');
    const more = guilty.length > 5 ? `, +${guilty.length - 5} more` : '';
    lines.push(`  ${sha.slice(0, 10)} — ${shown}${more}`);
  }
  return lines.join('\n');
}

export async function verifyStrikeBranchMergedIntoMain(issueId: string, projectPath: string): Promise<string> {
  const branchName = `strike/${issueId.toLowerCase()}`;
  const quotedBranch = shellQuote(branchName);

  await execAsync('git fetch origin main', {
    cwd: projectPath,
    encoding: 'utf-8',
    timeout: 60000,
  });

  let branchHead: string | undefined;
  try {
    const { stdout } = await execAsync(`git rev-parse --verify ${quotedBranch}`, {
      cwd: projectPath,
      encoding: 'utf-8',
      timeout: 10000,
    });
    branchHead = stdout.trim();
  } catch {
    // A merged PR may delete the branch. The forge record below remains authoritative.
  }

  if (branchHead) {
    try {
      await execAsync(`git merge-base --is-ancestor ${quotedBranch} origin/main`, {
        cwd: projectPath,
        encoding: 'utf-8',
        timeout: 10000,
      });
      return `${branchName} is contained in origin/main`;
    } catch {
      // Squash merges create a new commit, so the original branch is not an ancestor.
    }
  }

  try {
    const repo = await gitHubRepoForListing(projectPath);
    const { stdout } = await runGh(
      ['pr', 'list', ...(repo ? ['--repo', repo] : []), '--head', branchName, '--state', 'merged', '--json', 'headRefOid,mergeCommit,isCrossRepository', '--limit', '30'],
      { caller: 'cli', cwd: projectPath, timeout: 15000 },
    );
    const [pr] = ownRepositoryRows(JSON.parse(stdout) as Array<{ headRefOid?: string; mergeCommit?: { oid?: string }; isCrossRepository?: boolean }>);
    if (pr?.mergeCommit?.oid && (!branchHead || pr.headRefOid === branchHead)) {
      await execAsync(`git merge-base --is-ancestor ${shellQuote(pr.mergeCommit.oid)} origin/main`, {
        cwd: projectPath,
        encoding: 'utf-8',
        timeout: 10000,
      });
      return `${branchName} was merged by PR at ${pr.mergeCommit.oid}`;
    }
  } catch {
    // No matching merged PR or forge access; fall through to local patch equivalence.
  }

  if (branchHead) {
    const { stdout } = await execAsync(`git cherry origin/main ${quotedBranch}`, {
      cwd: projectPath,
      encoding: 'utf-8',
      timeout: 10000,
    });
    const missingCommits = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('+'))
      .map((line) => line.slice(1).trim())
      .filter((sha) => sha.length > 0);
    if (missingCommits.length === 0) {
      return `${branchName} has no commits missing from origin/main`;
    }

    const { paths, touchedByCommit } = await unlandedPaths(branchHead, missingCommits, projectPath);
    if (paths.length === 0) {
      return `${branchName} has no unlanded content on origin/main (${missingCommits.length} commit(s) differ by patch-id, but every path they touch is already identical on main)`;
    }
    throw new Error(
      `${branchName} has ${paths.length} path(s) whose content is missing from origin/main:\n` +
        `${describeUnlanded(paths, touchedByCommit)}\n` +
        `Re-check with: git diff ${branchName} origin/main -- <path>`,
    );
  }

  throw new Error(`${branchName} is unavailable locally and no merged PR was found on origin/main`);
}
