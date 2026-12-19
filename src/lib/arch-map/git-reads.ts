/**
 * Read-only git primitives for the impact engine (PAN-6658 NFR-1, NFR-3).
 *
 * Every call is an async `execFile('git', ['-C', dir, '-c', 'core.quotePath=false', ...])`
 * with argument arrays: the dashboard (PAN-6711) will import this module, so
 * nothing here may block the event loop. Nothing fetches and nothing writes.
 * User-supplied refs go after `--end-of-options`.
 *
 * `refResolves`, `resolveBaseRef` and `commitPaths` answer false/null on a
 * git failure. `branchChangedPaths`, `uncommittedPaths` and `logCommits`
 * reject; their callers turn the failure into a warning.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gitEnvForFolder } from '../git/folder-git.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

async function git(dir: string, args: string[]): Promise<string> {
  const env = await gitEnvForFolder(dir); // PAN-6850: never through the folder's own .git
  const { stdout } = await execFileAsync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], {
    ...(env ? { env } : {}),
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  return stdout;
}

function splitNul(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

export async function refResolves(dir: string, ref: string): Promise<boolean> {
  try {
    await git(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** `origin/<branch>` when it resolves, else `<branch>`, else null. */
export async function resolveBaseRef(dir: string, branch: string): Promise<string | null> {
  for (const ref of [`origin/${branch}`, branch]) {
    if (await refResolves(dir, ref)) return ref;
  }
  return null;
}

/** Files changed on `headRef` since it left `baseRef` (merge-base diff, renames as delete + add). */
export async function branchChangedPaths(dir: string, headRef: string, baseRef: string): Promise<string[]> {
  const mergeBase = (await git(dir, ['merge-base', '--end-of-options', baseRef, headRef])).trim();
  return splitNul(await git(dir, ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', mergeBase, headRef, '--']));
}

/** Staged, unstaged and untracked paths; a rename or copy yields both its paths. */
export async function uncommittedPaths(dir: string): Promise<string[]> {
  const entries = splitNul(await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']));
  const paths = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const status = entry.slice(0, 2);
    paths.add(entry.slice(3));
    // -z prints a rename or copy as "XY <new>\0<old>\0".
    if (/[RC]/.test(status) && i + 1 < entries.length) {
      paths.add(entries[i + 1]);
      i++;
    }
  }
  return [...paths];
}

/** Files a commit changed against its first parent (or the whole tree for a root commit); null when the commit is absent. */
export async function commitPaths(dir: string, sha: string): Promise<string[] | null> {
  if (!SHA_PATTERN.test(sha) || !(await refResolves(dir, sha))) return null;
  try {
    const parents = (await git(dir, ['rev-list', '--parents', '-n', '1', sha, '--'])).trim().split(/\s+/);
    if (parents.length < 2) {
      return splitNul(await git(dir, ['diff-tree', '--root', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', sha]));
    }
    return splitNul(await git(dir, ['diff', '--name-only', '--no-renames', '-z', `${sha}^1`, sha, '--']));
  } catch {
    return null;
  }
}

export interface LoggedCommit {
  sha: string;
  subject: string;
  authoredAt: string;
  paths: string[];
}

/**
 * Up to `max` commits selected by `revArgs`, newest first; `truncated` when more exist.
 * `revArgs` follow `--end-of-options`, so they are only ever revisions; fixed
 * `log` options such as `--first-parent` or `--since=<iso>` go in `options`.
 */
export async function logCommits(
  dir: string,
  revArgs: string[],
  max: number,
  options: string[] = [],
): Promise<{ commits: LoggedCommit[]; truncated: boolean }> {
  const output = await git(dir, [
    'log',
    '--no-renames',
    '--name-only',
    '--format=%x1e%H%x1f%s%x1f%aI',
    `--max-count=${max + 1}`,
    ...options,
    '--end-of-options',
    ...revArgs,
    '--',
  ]);
  const commits: LoggedCommit[] = [];
  for (const record of output.split('\x1e')) {
    if (!record.trim()) continue;
    const [header, ...rest] = record.split('\n');
    const [sha, subject, authoredAt] = header.split('\x1f');
    commits.push({ sha, subject, authoredAt, paths: rest.filter((line) => line.length > 0) });
  }
  const truncated = commits.length > max;
  return { commits: truncated ? commits.slice(0, max) : commits, truncated };
}
