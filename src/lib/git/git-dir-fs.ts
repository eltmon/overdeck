/**
 * PAN-6185: the spawn-free reader of a working tree's `.git` layout.
 *
 * Reads `.git` (a directory, or a `gitdir:` pointer file in a linked
 * worktree), `<gitDir>/commondir`, `HEAD`, loose refs and `packed-refs` with
 * `node:fs/promises` only. It never spawns git. When the files cannot settle
 * an answer (unborn branch, reftable, nested symref, unreadable `.git`), the
 * functions say so with `null`, and callers ask git instead. No cache here:
 * each call is a few small file reads, and callers cache.
 */
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * PAN-6174: the git dir a repo's worktrees share (`refs/stash` lives there),
 * read from `.git` without spawning. Falls back to `repoPath` itself.
 */
export async function resolveGitCommonDir(repoPath: string): Promise<string> {
  const dotGit = join(repoPath, '.git');
  try {
    if ((await stat(dotGit)).isDirectory()) return dotGit;
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf-8'))?.[1]?.trim();
    if (!pointer) return repoPath;
    const gitDir = resolve(repoPath, pointer);
    const common = (await readFile(join(gitDir, 'commondir'), 'utf-8').catch(() => '')).trim();
    return common ? resolve(gitDir, common) : gitDir;
  } catch {
    return repoPath;
  }
}

export interface GitDirs {
  /** The per-worktree git dir (`<repo>/.git`, or the target of a `.git` file's `gitdir:`). */
  gitDir: string;
  /** The shared git dir; equals gitDir for a primary checkout. */
  commonDir: string;
  /** True for a linked worktree: `.git` is a file and `<gitDir>/commondir` exists. */
  linked: boolean;
}

/** The git dirs of the working tree rooted at `repoPath`, or null when it has no readable `.git`. Spawns nothing. */
export async function readGitDirs(repoPath: string): Promise<GitDirs | null> {
  const dotGit = join(repoPath, '.git');
  try {
    const info = await stat(dotGit);
    if (info.isDirectory()) return { gitDir: dotGit, commonDir: dotGit, linked: false };
    if (!info.isFile()) return null;
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf-8'))?.[1]?.trim();
    if (!pointer) return null;
    const gitDir = resolve(repoPath, pointer);
    const common = await readFile(join(gitDir, 'commondir'), 'utf-8').then((s) => s.trim(), () => null);
    return common
      ? { gitDir, commonDir: resolve(gitDir, common), linked: true }
      : { gitDir, commonDir: gitDir, linked: false };
  } catch {
    return null;
  }
}

export interface HeadFs {
  /** `refs/heads/<name>` (or another ref) when HEAD is symbolic; null when detached. */
  symref: string | null;
  /** The full sha HEAD resolves to on disk; null when the ref cannot be resolved from files (unborn, reftable, nested symref). */
  sha: string | null;
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

async function readLooseRef(dir: string, ref: string): Promise<string | null> {
  const content = await readFile(join(dir, ref), 'utf-8').then((s) => s.trim(), () => null);
  return content && FULL_SHA.test(content) ? content : null;
}

async function readPackedRef(commonDir: string, ref: string): Promise<string | null> {
  const packed = await readFile(join(commonDir, 'packed-refs'), 'utf-8').catch(() => null);
  if (!packed) return null;
  for (const line of packed.split('\n')) {
    if (line.startsWith('#') || line.startsWith('^')) continue;
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const sha = line.slice(0, space);
    if (line.slice(space + 1).trim() === ref && FULL_SHA.test(sha)) return sha;
  }
  return null;
}

/**
 * HEAD read from disk, or null when `.git` or HEAD is unreadable or
 * unrecognized. A symbolic HEAD resolves through the loose ref in the git
 * dir, then in the common dir, then `packed-refs`; when none answers, `sha`
 * is null. Spawns nothing.
 */
export async function readHeadFs(repoPath: string): Promise<HeadFs | null> {
  const dirs = await readGitDirs(repoPath);
  if (!dirs) return null;
  const head = await readFile(join(dirs.gitDir, 'HEAD'), 'utf-8').then((s) => s.trim(), () => null);
  if (head === null) return null;
  if (FULL_SHA.test(head)) return { symref: null, sha: head };
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (!ref) return null;
  const sha = await readLooseRef(dirs.gitDir, ref)
    ?? (dirs.commonDir !== dirs.gitDir ? await readLooseRef(dirs.commonDir, ref) : null)
    ?? await readPackedRef(dirs.commonDir, ref);
  return { symref: ref, sha };
}
