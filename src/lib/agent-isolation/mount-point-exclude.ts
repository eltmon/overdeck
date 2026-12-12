/**
 * PAN-6162: hide the empty mount points Claude Code's sandbox creates at the workspace root from git.
 * For a write-denied path that does not exist, bubblewrap makes a 0-byte 0444 file on the host
 * while a sandbox command runs. Forwarded verbs (`pan done`, `pan sync-main`) run git on the host
 * during that command, so git would report them as untracked, and `git add -A` would commit them.
 *
 * There is no exit hook, so `clearSandboxMountPointExclude` drops the block instead at the next
 * launch in that workspace that is not an isolated Claude Code launch, unless a live isolation
 * root (`roots.ts`) still runs there (D-8).
 */
import { access, lstat, readlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { readExcludeBlock, removeExcludeBlock } from '../git/worktree-exclude.js';
import { ensureOwnedExcludeBlock, type WorkspaceSyncExcludeResult } from '../workspace-manager/sync-exclude.js';
import { readLiveRoots, type IsolationRoot } from './roots.js';

/** Claude Code's mandatory write denies under its cwd that make a mount-point file with Overdeck's policy (verified on Claude Code 2.1.346, 2026-12-12). */
export const CLAUDE_SANDBOX_MANDATORY_DENY_NAMES: readonly string[] = [
  '.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json', '.vscode', '.idea',
];

/** The first missing component of `relativePath`, walked from `workspace`, or null when every component exists or a non-directory blocks it. */
async function firstMissingComponent(workspace: string, relativePath: string): Promise<string | null> {
  const parts = relativePath.split('/').filter(Boolean);
  let accumulated = '';
  for (const part of parts) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    const absolute = join(workspace, ...accumulated.split('/'));
    try {
      const info = await lstat(absolute);
      if (!info.isDirectory() && accumulated !== relativePath) return null;
    } catch {
      return accumulated;
    }
  }
  return null;
}

/** Root-anchored patterns, in candidate order without duplicates: for each candidate that does not exist, its first missing component. */
export async function sandboxMountPointPatterns(workspace: string, denyWrite: readonly string[]): Promise<string[]> {
  const candidates: string[] = [...CLAUDE_SANDBOX_MANDATORY_DENY_NAMES];
  for (const path of denyWrite) {
    const rel = relative(workspace, path).split(sep).join('/');
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) candidates.push(rel);
  }

  const seen = new Set<string>();
  const patterns: string[] = [];
  for (const candidate of candidates) {
    const missing = await firstMissingComponent(workspace, candidate);
    if (missing === null) continue;
    const pattern = `/${missing}`;
    if (!seen.has(pattern)) {
      seen.add(pattern);
      patterns.push(pattern);
    }
  }
  return patterns;
}

/** Write the `isolation` exclude block for an isolated Claude Code launch's workspace. Never throws. */
export async function ensureSandboxMountPointExclude(
  workspace: string, denyWrite: readonly string[], platform: NodeJS.Platform = process.platform,
): Promise<WorkspaceSyncExcludeResult> {
  if (platform !== 'linux') return { status: 'skipped' };
  try {
    await access(join(workspace, '.git'));
  } catch {
    return { status: 'skipped' };
  }
  const patterns = await sandboxMountPointPatterns(workspace, denyWrite);
  return ensureOwnedExcludeBlock(workspace, 'isolation', patterns, { unsharedCommon: true });
}

export interface ClearMountPointExcludeDeps {
  liveRoots?: () => Promise<IsolationRoot[]>;
  procCwd?: (pid: number) => Promise<string | null>;
}

const defaultProcCwd = (pid: number): Promise<string | null> => readlink(`/proc/${pid}/cwd`).catch(() => null);

/** PAN-6162 D-8: drop the workspace's `isolation` block unless an isolated agent still runs there. Never throws. */
export async function clearSandboxMountPointExclude(
  workspace: string, deps: ClearMountPointExcludeDeps = {},
): Promise<{ status: 'removed' | 'kept-live' | 'absent' | 'skipped'; warning?: string }> {
  const { liveRoots = readLiveRoots, procCwd = defaultProcCwd } = deps;
  try {
    await access(join(workspace, '.git'));
  } catch {
    return { status: 'skipped' };
  }
  try {
    if ((await readExcludeBlock(workspace, 'isolation')) === null) return { status: 'absent' };
    for (const root of await liveRoots()) {
      const cwd = await procCwd(root.pid);
      if (cwd !== null && (cwd === workspace || cwd.startsWith(`${workspace}/`))) return { status: 'kept-live' };
    }
    await removeExcludeBlock(workspace, 'isolation');
    return { status: 'removed' };
  } catch (error) {
    return { status: 'skipped', warning: error instanceof Error ? error.message : String(error) };
  }
}
