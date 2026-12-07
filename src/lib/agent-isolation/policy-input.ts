/**
 * PAN-5754 D-8: gather the real values `buildIsolationPolicy` needs for one launch.
 * Async only (it runs in the dashboard server): `execFile` for git, `access`/`stat` for files.
 */
import { execFile } from 'node:child_process';
import { access, lstat, readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { YamlConfig } from '../config-yaml/schema.js';
import { getOverdeckHome } from '../paths.js';
import { herdrSocketPath } from '../terminal-backends/select.js';
import { readAgentIsolationConfig } from './config.js';
import { agentCacheDir } from './paths.js';
import {
  HOME_ALLOW_READ_ENTRIES,
  HOME_SECRET_ENTRIES,
  isGitLockName,
  OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT,
  type IsolationGitDir,
  type IsolationPolicyInput,
} from './policy.js';

const execFileAsync = promisify(execFile);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The workspace (when it is a repo) and each direct child directory holding a `.git` entry. */
async function findRepoRoots(workspace: string): Promise<string[]> {
  const roots: string[] = [];
  if (await exists(join(workspace, '.git'))) roots.push(workspace);
  let entries: string[] = [];
  try {
    entries = (await readdir(workspace, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return roots;
  }
  for (const name of entries) {
    if (name === '.git' || name === 'node_modules') continue;
    const child = join(workspace, name);
    if (await exists(join(child, '.git'))) roots.push(child);
  }
  return roots;
}

async function gitPath(repoRoot: string, flag: '--git-common-dir' | '--git-dir'): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', flag], { cwd: repoRoot, timeout: 10_000 });
    const out = stdout.trim();
    return out ? resolve(repoRoot, out) : null;
  } catch {
    return null;
  }
}

/** A sandbox placeholder is at least this old; git holds its own locks for milliseconds. */
export const STALE_LOCK_PLACEHOLDER_MS = 10_000;

/**
 * #6110: remove the empty read-only `*.lock` files an earlier isolated launch left at the top of
 * a git common dir (a sandbox mount point for a lock it denied by name), which make every host git
 * that takes that lock fail. Only a regular file, 0 bytes, with no write bit, older than
 * `STALE_LOCK_PLACEHOLDER_MS`, is removed: git creates its locks owner-writable, so a live lock
 * is never touched.
 */
export async function removeStaleLockPlaceholders(commonDir: string, now: number = Date.now()): Promise<string[]> {
  const names = await readdir(commonDir).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const name of names.filter(isGitLockName)) {
    const path = join(commonDir, name);
    try {
      const stats = await lstat(path);
      if (!stats.isFile() || stats.size !== 0 || (stats.mode & 0o222) !== 0) continue;
      if (now - stats.mtimeMs < STALE_LOCK_PLACEHOLDER_MS) continue;
      await unlink(path);
      removed.push(path);
    } catch {
      // Gone already, or not ours to remove: leave it.
    }
  }
  return removed;
}

async function gitDirsOf(repoRoot: string): Promise<IsolationGitDir | null> {
  const [commonDir, gitDir] = await Promise.all([gitPath(repoRoot, '--git-common-dir'), gitPath(repoRoot, '--git-dir')]);
  if (!commonDir || !gitDir) return null;
  await removeStaleLockPlaceholders(commonDir);
  const [commonEntries, worktreeNames] = await Promise.all([
    readdir(commonDir).catch(() => [] as string[]),
    readdir(join(commonDir, 'worktrees')).catch(() => [] as string[]),
  ]);
  return { commonDir, gitDir, commonEntries, worktreeNames };
}

/** The `entries` that exist under `root`; an entry ending in `*` matches sibling names by prefix. */
async function existingHomeEntries(root: string, entries: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('*')) {
      if (await exists(join(root, entry))) found.push(join(root, entry));
      continue;
    }
    const prefix = basename(entry).slice(0, -1);
    const parent = join(root, dirname(entry));
    const names = await readdir(parent).catch(() => [] as string[]);
    for (const name of names) if (name.startsWith(prefix)) found.push(join(parent, name));
  }
  return found;
}

export async function resolveIsolationPolicyInput(
  owner: { kind: 'agent' | 'conversation'; id: string },
  workspace: string,
  /** The global config layer; defaults to ~/.overdeck/config.yaml. */
  globalConfig?: YamlConfig | null,
): Promise<IsolationPolicyInput> {
  const homeDir = homedir();
  const uid = process.getuid?.() ?? 0;
  const config = readAgentIsolationConfig(globalConfig);
  const repoRoots = await findRepoRoots(workspace);
  const gitDirs = (await Promise.all(repoRoots.map(gitDirsOf))).filter((dirs): dirs is IsolationGitDir => dirs !== null);
  const overdeckHome = getOverdeckHome();

  return {
    overdeckHome,
    homeDir,
    workspace,
    repoRoots,
    gitDirs,
    owner,
    herdrSessionsDir: dirname(dirname(herdrSocketPath())),
    tmuxSocketDir: join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`),
    xdgRuntimeDir: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    allowDocker: config.allowDocker,
    extraAllowWrite: config.allowWrite,
    agentCacheDir: agentCacheDir(owner.kind, owner.id),
    homeSecretPaths: await existingHomeEntries(homeDir, HOME_SECRET_ENTRIES),
    overdeckSecretPaths: await existingHomeEntries(overdeckHome, OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT),
    homeAllowReadPaths: await existingHomeEntries(homeDir, HOME_ALLOW_READ_ENTRIES),
  };
}
