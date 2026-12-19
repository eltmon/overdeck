import { existsSync, lstatSync, mkdirSync, readlinkSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readGitDirs } from './git/git-dir-fs.js';
import { SYNC_SOURCES } from './paths.js';

const BUNDLED_HOOKS_DIR = SYNC_SOURCES.gitHooks;

/**
 * Remove git-hook symlinks whose Overdeck source was deleted (PAN-3881).
 *
 * `pan sync` and project registration install each file in
 * `sync-sources/hooks/git-hooks/` as a symlink in a repo's hooks dir. When a
 * hook is deleted from the sources, that symlink dangles forever. This removes
 * only entries that are symlinks, point directly into `sourceDir`, and whose
 * target no longer exists. Regular files, `.backup` copies, and links into any
 * other directory are never touched. A missing `sourceDir` prunes nothing, so a
 * broken install cannot strip every managed hook.
 *
 * @returns the names of the removed hooks.
 */
export function pruneDanglingGitHookLinks(hooksDir: string, sourceDir: string = BUNDLED_HOOKS_DIR): string[] {
  if (!existsSync(sourceDir) || !existsSync(hooksDir)) return [];
  const ownDir = resolve(sourceDir);
  const removed: string[] = [];

  let entries: string[];
  try {
    entries = readdirSync(hooksDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    const path = join(hooksDir, entry);
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
      const target = resolve(hooksDir, readlinkSync(path));
      if (dirname(target) !== ownDir) continue;
      if (existsSync(target)) continue;
      unlinkSync(path);
      removed.push(entry);
    } catch {
      // Unreadable entry: leave it alone.
    }
  }

  return removed;
}

export function installGitHooksInDir(gitDir: string): number {
  const hooksTarget = join(gitDir, 'hooks');
  let installed = 0;

  if (!existsSync(BUNDLED_HOOKS_DIR)) return 0;

  try {
    if (!existsSync(hooksTarget)) {
      mkdirSync(hooksTarget, { recursive: true });
    }

    pruneDanglingGitHookLinks(hooksTarget);

    const hooks = readdirSync(BUNDLED_HOOKS_DIR).filter((file) => {
      const path = join(BUNDLED_HOOKS_DIR, file);
      return existsSync(path) && statSync(path).isFile();
    });

    for (const hook of hooks) {
      const source = join(BUNDLED_HOOKS_DIR, hook);
      const target = join(hooksTarget, hook);

      if (existsSync(target)) {
        try {
          if (readlinkSync(target) === source) continue;
        } catch {
          // Not a symlink — preserve it before installing the managed hook.
        }
        renameSync(target, `${target}.backup`);
      }

      symlinkSync(source, target);
      installed++;
    }
  } catch {
    // Hooks are optional and must not block project registration.
  }

  return installed;
}

export interface GitHooksInstallResult {
  /** Hooks newly linked this run. */
  installed: number;
  /**
   * Set when `repoRoot` is a linked worktree: Overdeck installed nothing, and this is the
   * main checkout's hooks dir that the worktree shares. Null otherwise.
   */
  sharedHooksDir: string | null;
}

/**
 * Install the managed hooks for the working tree at `repoRoot` (PAN-6652).
 *
 * Reads the `.git` layout without spawning git. A main checkout or a submodule gets the
 * hooks in its own git dir. A linked worktree gets none: it shares the main checkout's
 * hooks dir, and the managed post-checkout guard exits early in a linked worktree, so
 * installing would only change the main checkout. No `.git` at all installs nothing.
 * `core.hooksPath` is deliberately not followed (a hook manager owns that directory).
 */
export async function installGitHooksForRepo(repoRoot: string): Promise<GitHooksInstallResult> {
  const dirs = await readGitDirs(repoRoot);
  // A `.git` file whose gitdir target is gone (a pruned worktree) must not make the
  // recursive mkdir below recreate `<main>/.git/worktrees/<name>/hooks`.
  if (!dirs || !existsSync(dirs.gitDir)) return { installed: 0, sharedHooksDir: null };
  if (dirs.linked && dirs.commonDir !== dirs.gitDir) {
    return { installed: 0, sharedHooksDir: join(dirs.commonDir, 'hooks') };
  }
  return { installed: installGitHooksInDir(dirs.gitDir), sharedHooksDir: null };
}
