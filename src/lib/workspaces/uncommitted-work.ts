/**
 * PAN-5979: does a workspace folder hold uncommitted work in any of its git
 * checkouts? The closed-issue reaper force-removes the folder (and every
 * `.swarm/worker-<n>` worktree inside it), so it asks this first and keeps the
 * folder, the branches and the volumes when the answer is not a clean "no".
 *
 * Fail closed: a git call that errors or times out, or a folder that cannot be
 * read, is reported as dirty with the reason. Callers never reap on doubt.
 *
 * What counts as work: any `git status` entry (modified, staged, conflicted, or
 * untracked and not ignored) except pipeline exhaust, which is narrower than
 * the `pan done` gate's set because here the file is deleted, not left on disk:
 * - the `.pan/` state plane (`isStatePlanePath`: continues, specs, test,
 *   review, feedback, `.tasks/`), the pipeline's own records;
 * - the generated `.husky/_/` hooks;
 * - untracked files under `.overdeck/` (machine-local runtime). A change to a
 *   tracked `.overdeck/` file, such as `.overdeck/context/`, is work.
 * Everything else under `.pan/` (drafts, notes, …) is work, and so are the
 * bookkeeping folders agents read as instructions (`.pan/skills/`,
 * `.pan/skill-overrides/`, `.pan/context/`, `.overdeck/memory/`, PAN-5814).
 */
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { isReviewRequiredBookkeepingPath } from '../cloister/bookkeeping-paths.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import {
  isGeneratedGitHookPath,
  isOverdeckWorkspaceRuntimePath,
  isStatePlanePath,
  parsePorcelainStatusEntries,
  type PorcelainStatusEntry,
} from '../state-plane.js';

const execFileAsync = promisify(execFile);

/** Bound on each `git status`, so a hung repo fails the check closed. */
const GIT_STATUS_TIMEOUT_MS = 30_000;
const GIT_STATUS_MAX_BUFFER = 32 * 1024 * 1024;

export type UncommittedWorkVerdict =
  | { clean: true; checked: string[] }
  | { clean: false; reason: string };

/** True when a `git status` entry is pipeline exhaust, never work product; see the module header. */
export function isPipelineExhaustEntry(entry: PorcelainStatusEntry): boolean {
  const { status, path } = entry;
  if (isReviewRequiredBookkeepingPath(path)) return false;
  if (isStatePlanePath(path) || isGeneratedGitHookPath(path)) return true;
  const normalized = path.replace(/\\/g, '/');
  return status === '??' && normalized.startsWith('.overdeck/') && isOverdeckWorkspaceRuntimePath(normalized);
}

/** The work paths in `git status --porcelain --untracked-files=all` output (empty when clean). */
export function uncommittedWorkPaths(porcelain: string): string[] {
  return parsePorcelainStatusEntries(porcelain)
    .filter((entry) => !isPipelineExhaustEntry(entry))
    .map((entry) => entry.path);
}

function hasGit(dir: string): boolean {
  return existsSync(join(dir, '.git'));
}

function childDirs(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
}

/**
 * Every git checkout the reaper would destroy with the folder: the folder
 * itself when it is a repo, any child with its own `.git` (polyrepo members,
 * required or not), and every checkout under a `.swarm/` (worker and slot
 * worktrees, which the parent repo's status never shows because `.swarm/` is
 * ignored). Ordinary source folders are not walked. Throws when a folder it
 * must read cannot be read.
 */
export function findWorkspaceCheckouts(workspacePath: string): string[] {
  const found = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    if (depth > 6) return;
    if (hasGit(dir)) found.add(dir);
    for (const child of childDirs(dir)) {
      if (child.name === '.git' || child.name === 'node_modules') continue;
      const path = join(dir, child.name);
      if (child.name === '.swarm') {
        for (const slot of childDirs(path)) visit(join(path, slot.name), depth + 2);
      } else if (hasGit(path)) {
        visit(path, depth + 1);
      }
    }
  };
  visit(workspacePath, 0);
  return [...found];
}

async function readStatus(dir: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'],
    { cwd: dir, encoding: 'utf-8', timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: GIT_STATUS_MAX_BUFFER },
  );
  return stdout;
}

/** Whether the issue's workspace folder holds uncommitted work; see the module header. */
export async function checkWorkspaceUncommittedWork(
  workspacePath: string,
  issueId: string,
): Promise<UncommittedWorkVerdict> {
  if (!existsSync(workspacePath)) return { clean: true, checked: [] };

  let checkouts: string[];
  try {
    checkouts = findWorkspaceCheckouts(workspacePath);
    // Configured member repos laid out under a path name (PAN-3254) are found
    // by the resolver even when the scan above missed them.
    for (const root of resolveWorkspaceRepoRoots(issueId, workspacePath)) {
      if (!root.degradedPolyrepo && hasGit(root.dir) && !checkouts.includes(root.dir)) checkouts.push(root.dir);
    }
  } catch (err) {
    return { clean: false, reason: `cannot list the checkouts in ${workspacePath}: ${err instanceof Error ? err.message : String(err)}` };
  }

  for (const dir of checkouts) {
    let porcelain: string;
    try {
      porcelain = await readStatus(dir);
    } catch (err) {
      const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
      return { clean: false, reason: `cannot read git status in ${dir}: ${message}` };
    }
    // A wrapper repo that does not ignore its member folders lists them as
    // untracked (`?? fe/`); each member is checked on its own instead.
    const paths = uncommittedWorkPaths(porcelain)
      .filter((path) => !checkouts.includes(join(dir, path.replace(/\/+$/, ''))));
    if (paths.length > 0) {
      const shown = paths.slice(0, 5).join(', ');
      const more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
      return { clean: false, reason: `uncommitted changes in ${dir}: ${shown}${more}` };
    }
  }
  return { clean: true, checked: checkouts };
}
