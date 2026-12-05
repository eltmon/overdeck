/**
 * PAN-5754: a `commondir` file at the top of a repository's main git dir tells git where that
 * repository's config, hooks and objects live. The isolation launcher creates it holding exactly
 * `.` (the git dir itself) and denies it to the sandbox. Any other `commondir` there (a link, a
 * directory, or other content) is not Overdeck's, so isolated launches are refused, before any token
 * is minted, until the operator has looked at it, and `pan doctor` reports it.
 *
 * The main git dir is found from the filesystem, never through git: git itself reads that
 * `commondir`, so asking git would follow the very file being checked.
 */
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

/** Why `<gitDir>/commondir` blocks isolated launches, or null when it is missing or the `.` placeholder. */
export async function commondirProblem(gitDir: string): Promise<string | null> {
  const path = join(gitDir, 'commondir');
  let isFile: boolean;
  try {
    isFile = (await lstat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `${path} cannot be checked: ${(error as Error).message}`;
  }
  if (!isFile) return `${path} is not a regular file`;
  const content = await readFile(path, 'utf8').catch(() => null);
  // git ignores one trailing newline, so ".\n" is the same placeholder.
  return content === '.' || content === '.\n' ? null : `${path} holds something other than "." (the placeholder Overdeck creates)`;
}

export const COMMONDIR_FIX = 'Inspect the file, then remove it or replace its content with "." (a trailing newline is fine)';

export function commondirRefusalMessage(problem: string): string {
  return `agent isolation: launch refused: ${problem}. A repository's git dir should have no commondir file, or the one Overdeck creates. ${COMMONDIR_FIX}; pan doctor reports it too.`;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

/**
 * The main git dir of the checkout at `root`, without running git: `<root>/.git` when it is a
 * directory; for a linked worktree, the dir its `.git` pointer names, followed by that worktree
 * dir's own `commondir` (the pointer `git worktree add` writes, which the sandbox denies). Null when
 * `root` is not a checkout.
 */
export async function mainGitDirOf(root: string): Promise<string | null> {
  const dotGit = join(root, '.git');
  if (await isDirectory(dotGit)) return dotGit;
  const pointer = await readFile(dotGit, 'utf8').catch(() => null);
  const match = pointer ? /^gitdir:\s*(.+?)\s*$/m.exec(pointer) : null;
  if (!match) return null;
  const worktreeGitDir = isAbsolute(match[1]!) ? match[1]! : resolve(root, match[1]!);
  const common = await readFile(join(worktreeGitDir, 'commondir'), 'utf8').catch(() => null);
  if (common === null) return worktreeGitDir;
  const value = common.trim();
  return isAbsolute(value) ? value : resolve(worktreeGitDir, value);
}

/** The workspace (when it is a checkout) and each direct child directory holding a `.git` entry. */
async function checkoutRoots(workspace: string): Promise<string[]> {
  const roots = [workspace];
  const children = await readdir(workspace, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    if (child.isDirectory() && child.name !== '.git' && child.name !== 'node_modules') roots.push(join(workspace, child.name));
  }
  return roots;
}

/** The commondir problems of every repository a workspace holds (the workspace repo and child repos). */
export async function sharedGitDirProblems(workspace: string): Promise<string[]> {
  const gitDirs = new Set<string>();
  for (const root of await checkoutRoots(workspace)) {
    const gitDir = await mainGitDirOf(root);
    if (gitDir) gitDirs.add(gitDir);
  }
  const problems = await Promise.all([...gitDirs].map(commondirProblem));
  return problems.filter((problem): problem is string => problem !== null);
}

/** Throws the launch refusal when any repository of `workspace` has a foreign commondir. */
export async function assertSharedGitDirsSafe(workspace: string): Promise<void> {
  const [problem] = await sharedGitDirProblems(workspace);
  if (problem) throw new Error(commondirRefusalMessage(problem));
}
