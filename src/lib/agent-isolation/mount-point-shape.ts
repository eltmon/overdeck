/**
 * PAN-6162 D-2: the untracked paths in `git status --porcelain` text that have the shape of a bubblewrap
 * mount point an open sandbox command left: first segment starts with '.' (or the path ends in a project
 * config name, which the policy denies in subdirectories too, PAN-6284), a regular file of 0 bytes with
 * no write bit, in a repository with an `isolation` exclude block (an isolated Claude Code agent works
 * there). It matches by shape, not by name, so a new Claude Code deny name cannot block a gate. Never throws.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { readExcludeBlock } from '../git/worktree-exclude.js';
import { parsePorcelainStatusPaths } from '../state-plane.js';
import { PROJECT_CONFIG_NAMES } from './policy.js';

function hasMountPointShape(path: string): boolean {
  const segments = path.split('/');
  return (segments[0]!.startsWith('.') && !path.endsWith('/')) || PROJECT_CONFIG_NAMES.includes(segments.at(-1)!);
}

/** `gitEnv`: the repository's trusted git environment (PAN-6702), when the caller runs git with one. */
export async function sandboxMountPointPaths(porcelain: string, repoRoot: string, gitEnv?: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const candidates = porcelain.split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.startsWith('?? '))
      .map((line) => parsePorcelainStatusPaths(line)[0])
      .filter((path): path is string => path !== undefined && hasMountPointShape(path));
    if (candidates.length === 0) return [];
    if ((await readExcludeBlock(repoRoot, 'isolation', gitEnv)) === null) return [];

    const kept: string[] = [];
    for (const path of candidates) {
      try {
        const info = await lstat(join(repoRoot, path));
        if (info.isFile() && info.size === 0 && (info.mode & 0o222) === 0) kept.push(path);
      } catch { /* missing or unreadable: not a mount point */ }
    }
    return kept;
  } catch {
    return [];
  }
}
