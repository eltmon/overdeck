/**
 * PAN-5754 D-8: gather the real values `buildIsolationPolicy` needs for one launch.
 * Async only (it runs in the dashboard server): `execFile` for git, `access`/`stat` for files.
 */
import { execFile } from 'node:child_process';
import { access, lstat, readdir, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { loadGlobalConfig } from '../config-yaml/load.js';
import type { YamlConfig } from '../config-yaml/schema.js';
import { getCanonicalOverdeckHome, getOverdeckHome } from '../paths.js';
import { claudeProjectDir, claudeProjectsRoot } from '../runtimes/storage/claude-code.js';
import { HOME_TRANSCRIPT_ENTRIES } from '../runtimes/storage/home-transcripts.js';
import { herdrSocketPath } from '../terminal-backends/select.js';
import { readAgentIsolationConfig } from './config.js';
import { agentCacheDir } from './paths.js';
import {
  HOME_ALLOW_READ_ENTRIES,
  HOME_SECRET_ENTRIES,
  isGitLockName,
  OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT,
  PROJECT_CONFIG_NAMES,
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

/** True when something is at `path`, a dangling symlink included. */
async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

/**
 * PAN-6284: every `.claude` and `.mcp.json` at or below one of `roots` that exists now: tracked, or
 * untracked and not ignored, as git lists them; a root outside a repository is checked at its top only.
 *
 * Only existing paths, because the Linux sandbox enforces a write deny for a literal path alone: it
 * ignores a pattern (`**` + `/.claude`), and for a missing path it makes the missing directory appear.
 * One created later stays writable to Bash; the file tools are held by pattern rules instead
 * (`renderIsolationClaudeSettings`). Ignored directories (`node_modules`, `.swarm/`) come and go while
 * an agent runs, so they are left out.
 */
export async function findProjectConfigPaths(roots: readonly string[]): Promise<string[]> {
  const pathspecs = PROJECT_CONFIG_NAMES.flatMap((name) => [`:(glob)**/${name}`, `:(glob)**/${name}/**`]);
  const found = new Set<string>();
  for (const root of new Set(roots)) {
    const candidates = new Set(PROJECT_CONFIG_NAMES.map((name) => join(root, name)));
    const listed = await execFileAsync(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs],
      { cwd: root, env: { ...process.env, LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
    ).then(({ stdout }) => stdout.split('\0').filter(Boolean), async (error: Error) => {
      if (!error.message.includes('not a git repository') && await present(root)) {
        console.warn(`[agent-isolation] nested project config under ${root} is not write-denied: git could not list it: ${error.message}`);
      }
      return [] as string[];
    });
    for (const file of listed) {
      const parts = file.split('/');
      const end = parts.findIndex((part) => PROJECT_CONFIG_NAMES.includes(part));
      candidates.add(join(root, ...parts.slice(0, end + 1)));
    }
    for (const path of candidates) if (await present(path)) found.add(path);
  }
  return [...found];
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

/**
 * The conversation search index and its journal files, at the default path and where
 * `conversationSearch.dbPath` puts it (PAN-7023). The default is in `~/.overdeck` even when
 * OVERDECK_HOME names another directory (PAN-7048; `conversationSearch` in config-yaml/defaults.ts).
 */
async function searchIndexPaths(config: YamlConfig | null): Promise<string[]> {
  const paths = [join(getCanonicalOverdeckHome(), 'conversations', 'embeddings.db')];
  const dbPath = config?.conversationSearch?.dbPath;
  if (dbPath && isAbsolute(dbPath)) paths.push(dbPath);
  return (await Promise.all(paths.map((path) => existingHomeEntries(dirname(path), [`${basename(path)}*`])))).flat();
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
  const claudeProjectsDir = claudeProjectsRoot(homeDir);
  // Claude Code names the directory after its working directory, which the kernel may report resolved.
  const realWorkspace = await realpath(workspace).catch(() => workspace);

  return {
    overdeckHome,
    homeDir,
    workspace,
    workspaces: [...new Set([workspace, realWorkspace])],
    attachmentsDir: join(overdeckHome, 'conversation-attachments', owner.id),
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
    homeTranscriptPaths: [
      ...await existingHomeEntries(homeDir, HOME_TRANSCRIPT_ENTRIES),
      ...await searchIndexPaths(globalConfig === undefined ? loadGlobalConfig() : globalConfig),
    ],
    claudeProjectsDir,
    ownClaudeProjectDirs: [...new Set([workspace, realWorkspace])].map((cwd) => claudeProjectDir(cwd, claudeProjectsDir)),
    projectConfigPaths: await findProjectConfigPaths([workspace, ...repoRoots, ...config.allowWrite]),
  };
}
