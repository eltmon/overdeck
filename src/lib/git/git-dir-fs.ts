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
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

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

/**
 * GIT_CEILING_DIRECTORIES entries, resolved through realpath like git does by
 * default (an entry that does not exist keeps its `path.resolve` form).
 */
async function ceilingDirs(): Promise<Set<string>> {
  const raw = process.env.GIT_CEILING_DIRECTORIES ?? '';
  const entries = raw.split(':').filter((p) => p.startsWith('/')).map((p) => resolve(p));
  return new Set(await Promise.all(entries.map((p) => realpath(p).catch(() => p))));
}

const isDir = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);
const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);

/**
 * Git's own minimum for a repository (setup.c is_git_directory): a readable
 * `HEAD` in the git dir holding a symref or a full sha, and `objects/` and
 * `refs/` directories in the common dir (a linked worktree's shared dir).
 */
async function isGitDirectory(dirs: GitDirs): Promise<boolean> {
  const head = await readFile(join(dirs.gitDir, 'HEAD'), 'utf-8').then((s) => s.trim(), () => null);
  if (head === null || !(/^ref:\s*refs\//.test(head) || FULL_SHA.test(head))) return false;
  const [objects, refs] = await Promise.all([isDir(join(dirs.commonDir, 'objects')), isDir(join(dirs.commonDir, 'refs'))]);
  return objects && refs;
}

/**
 * The working-tree root containing `dir`, or null when `dir` does not exist,
 * is inside a `.git` directory, or has no ancestor whose `.git` passes
 * `isGitDirectory`. Symlinks are resolved like `git rev-parse
 * --show-toplevel`; the search never climbs into a GIT_CEILING_DIRECTORIES
 * entry. A `.git` directory that fails the check is skipped (git keeps
 * climbing), but a `.git` file that does not lead to a repository ends the
 * search with null, because git stops there with "invalid gitfile" or "not a
 * git repository". Spawns nothing (PAN-6483).
 */
export async function findGitToplevel(dir: string): Promise<string | null> {
  let current: string;
  try {
    if (!(await stat(dir)).isDirectory()) return null;
    current = await realpath(dir);
  } catch {
    return null;
  }
  if (current.split('/').includes('.git')) return null;
  const ceilings = await ceilingDirs();
  for (;;) {
    const dirs = await readGitDirs(current);
    if (dirs && await isGitDirectory(dirs)) return current;
    if (await isFile(join(current, '.git'))) return null;
    const parent = dirname(current);
    if (parent === current || ceilings.has(parent)) return null;
    current = parent;
  }
}

export interface GitRemoteState {
  readonly commonDir: string;
  readonly branch: string | null;
  readonly hasRemotes: boolean;
  /** True when `[branch "<current>"]` has both `remote` and `merge` (including `remote = .`). */
  readonly hasConfiguredUpstream: boolean;
  /** Mtime fingerprint that changes on push, fetch, or remote/upstream config edits (PAN-6483). */
  readonly refStamp: string;
}

async function mtimeOrZero(path: string): Promise<number> {
  return stat(path).then((info) => info.mtimeMs, () => 0);
}

const UNSUPPORTED_CONFIG_RE = /^\s*\[\s*include(?:if)?\b|^\s*worktreeconfig\s*=\s*true\b|^\s*\[[^\]"\s]+\.[^\]"]*\]/im;

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Spawn-free read of remotes and the current branch's upstream from
 * `<commonDir>/config`, plus a ref-mtime stamp (PAN-6483). Returns null when
 * the repo cannot be read or uses config this parser does not model
 * (include/includeIf, worktreeConfig, dotted section headers, legacy
 * `<commonDir>/remotes/` files): the caller then asks git.
 */
export async function readGitRemoteState(repoPath: string): Promise<GitRemoteState | null> {
  const dirs = await readGitDirs(repoPath);
  if (!dirs) return null;
  const configPath = join(dirs.commonDir, 'config');
  let configText: string;
  let configMtime: number;
  try {
    const [text, info] = await Promise.all([readFile(configPath, 'utf-8'), stat(configPath)]);
    configText = text;
    configMtime = info.mtimeMs;
  } catch {
    return null;
  }
  if (UNSUPPORTED_CONFIG_RE.test(configText)) return null;
  if (await readdir(join(dirs.commonDir, 'remotes')).then((entries) => entries.length > 0, () => false)) return null;

  const head = await readHeadFs(repoPath);
  const branch = head?.symref?.startsWith('refs/heads/') ? head.symref.slice('refs/heads/'.length) : null;

  const remoteNames = new Set<string>();
  let branchRemote: string | null = null;
  let branchMerge: string | null = null;
  let section: { kind: 'remote' | 'branch'; name: string } | null = null;
  for (const rawLine of configText.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(\S+)(?:\s+"([^"]+)")?\]$/.exec(line);
    if (header) {
      const kind = header[1]!.toLowerCase();
      const name = header[2];
      if (kind === 'remote' && name) {
        remoteNames.add(name);
        section = { kind: 'remote', name };
      } else if (kind === 'branch' && name) {
        section = { kind: 'branch', name };
      } else {
        section = null;
      }
      continue;
    }
    if (section?.kind === 'branch' && branch !== null && section.name === branch) {
      const kv = /^([a-zA-Z0-9-]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const value = unquote(kv[2]!.trim());
      if (key === 'remote') branchRemote = value;
      else if (key === 'merge') branchMerge = value;
    }
  }

  const hasRemotes = remoteNames.size > 0;
  const hasConfiguredUpstream = Boolean(branch && branchRemote && branchMerge);
  const remoteTrackingRef = hasConfiguredUpstream && branchRemote !== '.' && branchMerge!.startsWith('refs/heads/')
    ? join(dirs.commonDir, 'refs', 'remotes', branchRemote!, branchMerge!.slice('refs/heads/'.length))
    : null;
  const remoteDirs = [...remoteNames].sort().map((r) => join(dirs.commonDir, 'refs', 'remotes', r));
  const fetchHeads = [...new Set([join(dirs.gitDir, 'FETCH_HEAD'), join(dirs.commonDir, 'FETCH_HEAD')])];
  const stamps = await Promise.all([
    mtimeOrZero(join(dirs.commonDir, 'packed-refs')),
    ...fetchHeads.map((p) => mtimeOrZero(p)),
    mtimeOrZero(join(dirs.commonDir, 'refs', 'remotes')),
    ...(remoteTrackingRef ? [mtimeOrZero(remoteTrackingRef)] : []),
    ...remoteDirs.map((d) => mtimeOrZero(d)),
    ...(branch ? remoteDirs.map((d) => mtimeOrZero(dirname(join(d, branch)))) : []),
  ]);
  return {
    commonDir: dirs.commonDir,
    branch,
    hasRemotes,
    hasConfiguredUpstream,
    refStamp: `${configMtime}:${stamps.join(':')}`,
  };
}
