/**
 * PAN-5853 WI-6: remove the handoff worktree of an archived Flywheel successor
 * only when nothing can be lost.
 *
 * A worktree is removed when it is a linked worktree (not a primary checkout),
 * not an issue workspace, not the external review worktree of an issue (PAN-7003), not the working directory of any unarchived
 * conversation, not in use by any process, clean, has no commit missing
 * from every remote, and holds no gitignored file outside the rebuildable
 * build and cache directories and the handoff brief (PAN-6828) (`git worktree remove` deletes ignored files,
 * and plain `git status` does not list them). Removal is `git worktree remove <path>` run from the
 * repository's git dir: never `--force`, never `rm -rf`, and the branch is kept. Every
 * outcome is one `close-out:remove-handoff-worktree` step, ok or skipped.
 */
import { execFile } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';
import { promisify } from 'node:util';

import { gitEnvForFolder } from '../git/folder-git.js';
import { registeredCommonDir, worktreeRemovalEnv } from '../git/host-git-dir.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import type { LegacyConversation } from '../overdeck/conversations.js';
import { pidsWithCwdUnder } from '../process-cwd.js';
import { isExternalReviewWorktree } from '../workspace-manager/issue-members.js';
import { stepOk, stepSkipped, type StepResult } from './types.js';

const execFileAsync = promisify(execFile);
const STEP = 'close-out:remove-handoff-worktree';
export const ISSUE_WORKSPACE = /\/workspaces\/feature-[^/]+$/;
/** Ignored paths that a build or install recreates; anything else ignored keeps the worktree. */
// Directories only: git reports an ignored directory with a trailing slash, so a
// regular file named e.g. `notes/target` never matches and stays protected.
const REBUILDABLE_IGNORED = /(^|\/)(node_modules|dist|\.cache|target|coverage|\.wrangler|\.turbo)\/|(^|\/)\.husky\/_\//;
/**
 * PAN-6828: exact paths from the worktree root. The handoff's transcript keeps the
 * brief's content, and a build recreates the Android directories.
 */
const DISPOSABLE_IGNORED = /^\.pan\/handoff-[^/]*\.md$|^apps\/mobile\/android\/(build|\.gradle)\//;
const LISTED_IGNORED_PATHS = 3;

export interface HandoffWorktreeDeps {
  git?: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<string>;
  pidsUnder?: (dir: string) => Promise<string[]>;
  /** Every unarchived local conversation's cwd, read at call time. */
  unarchivedCwds?: () => string[];
  processCwd?: () => string;
}

/** The cwd of every unarchived local conversation row, including agent, planning and specialist rows. */
export function listUnarchivedConversationCwds(): string[] {
  const rows = getOverdeckDatabase()
    .prepare(`SELECT cwd FROM conversations WHERE archived_at IS NULL AND origin <> 'vault'`)
    .all() as Array<{ cwd: string | null }>;
  return rows.flatMap((row) => (row.cwd ? [row.cwd] : []));
}

/** pidsWithCwdUnder answers [] when /proc cannot be read; throw instead so the worktree is kept. */
async function pidsInUseUnder(dir: string): Promise<string[]> {
  await access('/proc/self/cwd');
  return pidsWithCwdUnder(dir);
}

/** Git in an agent's folder, never through the folder's own `.git`. */
export async function worktreeGit(args: string[], cwd: string, given?: NodeJS.ProcessEnv): Promise<string> {
  const env = given ?? await gitEnvForFolder(cwd); // PAN-6850: never through the folder's own .git
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 60_000, ...(env ? { env } : {}) });
  return stdout;
}

const defaultDeps: Required<HandoffWorktreeDeps> = {
  git: worktreeGit,
  pidsUnder: pidsInUseUnder,
  unarchivedCwds: listUnarchivedConversationCwds,
  processCwd: () => process.cwd(),
};

export async function realOrSelf(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

export function atOrInside(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(`${dir}${sep}`);
}

function message(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === 'string' && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

/** The files inside the ignored `entries`: git reports a wholly ignored directory as one entry. */
async function ignoredFiles(entries: string[], path: string, deps: Required<HandoffWorktreeDeps>): Promise<string[]> {
  try {
    const listed = await deps.git(['--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...entries], path);
    const files = listed.split('\0').filter(Boolean);
    return files.length > 0 ? files : entries;
  } catch {
    return entries; // Too many files to list: the directory names still say what is kept.
  }
}

/** The worktree's uncommitted and untracked paths, counted, or null when it is clean. */
export async function uncommittedReason(path: string, git: Required<HandoffWorktreeDeps>['git']): Promise<string | null> {
  // --untracked-files=all: the checks must not depend on status.showUntrackedFiles.
  const dirty = (await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty'], path)).split('\n').filter((line) => line.trim()).length;
  return dirty > 0 ? `${dirty} uncommitted or untracked paths` : null;
}

/** The worktree's commits that no remote branch holds, counted, or null when every one is pushed. */
export async function unpushedReason(path: string, git: Required<HandoffWorktreeDeps>['git']): Promise<string | null> {
  const unpushed = Number.parseInt((await git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], path)).trim(), 10);
  if (!Number.isFinite(unpushed)) return 'could not count commits missing from the remotes';
  return unpushed > 0 ? `${unpushed} commits on no remote branch` : null;
}

/** Why the worktree at `path` must be kept, or null when it may be removed. */
async function keepReason(path: string, deps: Required<HandoffWorktreeDeps>): Promise<string | null> {
  const [gitDir, commonDir] = (await deps.git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], path))
    .split('\n').map((line) => line.trim()).filter(Boolean);
  if (!gitDir || !commonDir || await realOrSelf(gitDir) === await realOrSelf(commonDir)) return 'the primary checkout of its repository';
  if (isExternalReviewWorktree(path)) return 'the review worktree of an issue; Overdeck does not own it';
  if (ISSUE_WORKSPACE.test(path)) return 'an issue workspace; close-out teardown owns it';
  for (const cwd of deps.unarchivedCwds()) {
    if (atOrInside(await realOrSelf(cwd), path)) return 'also the working directory of an unarchived conversation';
  }
  let pids: string[];
  try {
    pids = await deps.pidsUnder(path);
  } catch (error) {
    return `could not check which processes use it: ${message(error)}`;
  }
  const ownCwd = await realOrSelf(deps.processCwd());
  if (pids.length > 0 || atOrInside(ownCwd, path)) return `in use by process ${pids.length > 0 ? pids.join(', ') : String(process.pid)}`;
  const uncommitted = await uncommittedReason(path, deps.git);
  if (uncommitted !== null) return uncommitted;
  const ignored = (await deps.git(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=dirty'], path))
    .split('\0')
    .filter((entry) => entry.startsWith('!! '))
    .map((entry) => entry.slice(3))
    .filter((entry) => !REBUILDABLE_IGNORED.test(entry) && !DISPOSABLE_IGNORED.test(entry));
  if (ignored.length > 0) {
    const files = await ignoredFiles(ignored, path, deps);
    const more = files.length > LISTED_IGNORED_PATHS ? ` (+${files.length - LISTED_IGNORED_PATHS} more)` : '';
    return `ignored files would be deleted: ${files.slice(0, LISTED_IGNORED_PATHS).join(', ')}${more}`;
  }
  return unpushedReason(path, deps.git);
}

/** Remove each archived successor's clean, pushed handoff worktree; keep and name every other one. */
export async function removeHandoffWorktrees(
  convs: ReadonlyArray<Pick<LegacyConversation, 'name' | 'cwd'>>,
  overrides: HandoffWorktreeDeps = {},
): Promise<StepResult[]> {
  const deps: Required<HandoffWorktreeDeps> = { ...defaultDeps, ...overrides };
  const steps: StepResult[] = [];
  const seen = new Set<string>();

  for (const conv of convs) {
    if (!conv.cwd || !(await exists(conv.cwd))) {
      steps.push(stepSkipped(STEP, [`Worktree ${conv.cwd} of ${conv.name} is already gone`]));
      continue;
    }
    let path: string;
    try {
      path = await realOrSelf((await deps.git(['rev-parse', '--show-toplevel'], conv.cwd)).trim());
    } catch {
      steps.push(stepSkipped(STEP, [`Kept worktree ${conv.cwd} of ${conv.name}: not a git worktree`]));
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);

    const kept = (reason: string) => steps.push(stepSkipped(STEP, [`Kept worktree ${path} of ${conv.name}: ${reason}`]));
    try {
      const reason = await keepReason(path, deps);
      if (reason !== null) {
        kept(reason);
        continue;
      }
      // PAN-6860: the pinned environment names a shared git dir Overdeck made, so `git worktree list` there
      // does not show the main checkout.
      const repository = await registeredCommonDir((await deps.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], path)).trim());
      const pinned = await gitEnvForFolder(path); // unset for a project nobody registered: git finds the repository itself
      try {
        await deps.git(['worktree', 'remove', path], repository, pinned && worktreeRemovalEnv(pinned));
      } catch (error) {
        kept(`git worktree remove failed: ${message(error)}`);
        continue;
      }
      steps.push(stepOk(STEP, [`Removed worktree ${path} (branch kept)`]));
    } catch (error) {
      kept(`git failed: ${message(error)}`);
    }
  }
  return steps;
}
