/**
 * PAN-5754 D-8: gather the real values `buildIsolationPolicy` needs for one launch.
 * Async only (it runs in the dashboard server): `execFile` for git, `access`/`stat` for files.
 */
import { execFile } from 'node:child_process';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { YamlConfig } from '../config-yaml/schema.js';
import { getOverdeckHome } from '../paths.js';
import { herdrSocketPath } from '../terminal-backends/select.js';
import { readAgentIsolationConfig } from './config.js';
import { PACKAGE_CACHE_DIRS, type IsolationPolicyInput } from './policy.js';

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

async function gitCommonDir(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, timeout: 10_000 });
    const out = stdout.trim();
    return out ? resolve(repoRoot, out) : null;
  } catch {
    return null;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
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
  const gitCommonDirs = [...new Set((await Promise.all(repoRoots.map(gitCommonDir))).filter((dir): dir is string => dir !== null))];
  const cacheCandidates = PACKAGE_CACHE_DIRS.map((dir) => join(homeDir, dir));
  const existingCacheDirs = (await Promise.all(cacheCandidates.map(async (dir) => ((await isDirectory(dir)) ? dir : null))))
    .filter((dir): dir is string => dir !== null);

  return {
    overdeckHome: getOverdeckHome(),
    homeDir,
    workspace,
    repoRoots,
    gitCommonDirs,
    owner,
    herdrSessionsDir: dirname(dirname(herdrSocketPath())),
    tmuxSocketDir: join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`),
    xdgRuntimeDir: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    allowDocker: config.allowDocker,
    extraAllowWrite: config.allowWrite,
    existingCacheDirs,
  };
}
