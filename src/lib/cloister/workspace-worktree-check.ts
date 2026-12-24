/**
 * PAN-5932: verification runs only in a workspace that is its own git worktree.
 *
 * A metadata-only directory (`.overdeck/` and `.pan/`, no worktree) sits
 * inside the primary checkout, so git run there resolves to the enclosing
 * repository. Verification then recorded the primary checkout's `main` HEAD
 * and ran its gates against that code, so it could pass or fail for the wrong
 * commit. Before any gate runs or any head is recorded, every repo root of the
 * workspace must be its own worktree (`git rev-parse --show-toplevel` equals
 * the root) and be on the branch the pipeline expects. Otherwise verification
 * is refused, the refusal is journaled as `verification.refused`, and the
 * operator is told to run `pan workspace create <id>`, whose pre-worktree
 * metadata staging turns a metadata-only directory into a real worktree.
 */
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';

import { hostGitEnv, NO_WORKTREE_RECORD } from '../git/folder-git.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { layoutOfRoot } from '../workspace-root-layout.js';
import { holdsOnlyPreWorktreeMetadata } from '../workspace-manager/setup-marker.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { announceVerificationFailure } from './verification-escalation.js';
import type { VerificationRunnerOutcome } from './verification-types.js';

/** Runs git with argv in `cwd`; resolves trimmed stdout; rejects on a non-zero exit. */
export type WorktreeGit = (args: readonly string[], cwd: string) => Promise<string>;

async function defaultGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await promisify(execFile)('git', [...args], { cwd, env: await hostGitEnv(cwd), encoding: 'utf-8', timeout: 10_000 });
  return stdout.trim();
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** Why a repo root fails the check: not a worktree, on another branch, or unreadable by git. */
export type WorktreeMismatchKind = 'not-a-worktree' | 'wrong-branch' | 'git-failed';

/** Why a repo root is not a worktree on its expected branch. */
export interface WorktreeMismatch {
  readonly kind: WorktreeMismatchKind;
  readonly detail: string;
}

/** The first stderr line of a failed git call, or why it ended (timeout, spawn error). */
function gitFailure(err: unknown): string {
  const e = err as { stderr?: unknown; killed?: boolean; signal?: unknown; message?: unknown };
  if (e?.killed) return `git timed out${e.signal ? ` (${String(e.signal)})` : ''}`;
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim().split('\n')[0] : '';
  return stderr || String(e?.message ?? err).split('\n')[0]!;
}

function couldNotRead(dir: string, err: unknown): WorktreeMismatch {
  return { kind: 'git-failed', detail: `could not read the workspace ${dir} (git failed: ${gitFailure(err)})` };
}

/**
 * Why `dir` is not a worktree on `expectedBranch`, or null when it is. The
 * toplevel is compared by realpath, so a symlinked projects directory still
 * matches. A git call that fails for any reason but "not a git repository"
 * (a timeout, a corrupt index, a missing git) is `git-failed`: the workspace
 * could not be read, which is not evidence that it is not a worktree.
 */
export async function worktreeMismatch(
  dir: string,
  expectedBranch: string,
  git: WorktreeGit = defaultGit,
): Promise<WorktreeMismatch | null> {
  if (!await lstat(dir).then(() => true, () => false)) {
    return { kind: 'not-a-worktree', detail: `${dir} does not exist` };
  }
  let toplevel: string;
  try {
    toplevel = await git(['rev-parse', '--show-toplevel'], dir);
  } catch (err) {
    const why = gitFailure(err);
    return /not a git repository/i.test(why) || why.includes(NO_WORKTREE_RECORD)
      ? { kind: 'not-a-worktree', detail: `${dir} is not inside a git worktree (${why})` }
      : couldNotRead(dir, err);
  }
  const [want, got] = await Promise.all([realpathOrSelf(dir), realpathOrSelf(toplevel)]);
  if (got !== want) {
    return { kind: 'not-a-worktree', detail: `${dir} is not its own worktree: git resolves it to the enclosing repository ${toplevel}` };
  }
  let branch: string;
  try {
    branch = await git(['branch', '--show-current'], dir);
  } catch (err) {
    return couldNotRead(dir, err);
  }
  if (branch !== expectedBranch) {
    return { kind: 'wrong-branch', detail: `${dir} is on ${branch || 'a detached HEAD'}, not ${expectedBranch}` };
  }
  return null;
}

export interface WorktreeRefusal {
  readonly kind: WorktreeMismatchKind;
  readonly detail: string;
  readonly fix: string;
}

/**
 * Check every repo root of the workspace. A strike workspace
 * (`feature-<id>-strike`) is on `strike/<id>`; any other root is on its
 * resolved source branch (`feature/<id>` unless the repo sets a prefix).
 */
export async function checkWorkspaceIsWorktree(
  issueId: string,
  workspacePath: string,
  git: WorktreeGit = defaultGit,
): Promise<WorktreeRefusal | null> {
  const id = issueId.toUpperCase();
  const createFix = `the workspace is not set up as a worktree: run \`pan workspace create ${id}\`, then \`pan review request ${id}\``;
  const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  if (roots.some((root) => root.degradedPolyrepo)) {
    return { kind: 'not-a-worktree', detail: `no member repo worktree was found in ${workspacePath}`, fix: createFix };
  }
  const strike = basename(workspacePath).endsWith('-strike');
  for (const root of roots) {
    // A `link_type: symlink` polyrepo member is a read-only link to the
    // primary checkout and has no feature branch by design. PAN-6944: a member
    // root is never skipped; each must be on its own source branch.
    if (layoutOfRoot(root) === 'wrapper' && await lstat(root.dir).then((stat) => stat.isSymbolicLink(), () => false)) continue;
    const expected = strike ? `strike/${issueId.toLowerCase()}` : root.sourceBranch;
    const mismatch = await worktreeMismatch(root.dir, expected, git);
    if (!mismatch) continue;
    const fix = mismatch.kind === 'wrong-branch'
      ? `commit or discard any changes in ${root.dir}, run \`git -C ${root.dir} switch ${expected}\`, then \`pan review request ${id}\``
      : mismatch.kind === 'git-failed'
        ? `run \`git -C ${root.dir} status\` to see why git cannot read it, fix that, then \`pan review request ${id}\``
        : createFix;
    return { kind: mismatch.kind, detail: mismatch.detail, fix };
  }
  return null;
}

/**
 * The review doors' answer for a workspace that fails the check, or null.
 * `/trigger` and the forced re-review of an approved PR call it before any
 * dirty check, push, tracker transition or review dispatch, because git in a
 * metadata-only directory reads the primary checkout (PAN-5932).
 */
export async function worktreeDoorRefusal(
  issueId: string,
  workspacePath: string,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const refusal = await checkWorkspaceIsWorktree(issueId, workspacePath);
  if (!refusal) return null;
  console.log(`[review] Refusing ${issueId}: ${refusal.detail}`);
  return {
    status: 409,
    body: { success: false, error: `Review refused: ${refusal.detail}`, hint: refusal.fix, reason: refusal.kind },
  };
}

/**
 * Journal and announce a refused verification, and answer the door. Runs no
 * gate and records no head.
 */
export function refuseVerificationOutsideWorktree(
  issueId: string,
  workspacePath: string,
  logPrefix: string,
  refusal: WorktreeRefusal,
): VerificationRunnerOutcome {
  const message = `Verification refused: ${refusal.detail}. Fix: ${refusal.fix}`;
  console.warn(`[${logPrefix}] ${issueId}: ${message}`);
  appendPipelineEntry(workspacePath, {
    type: 'verification.refused',
    issueId: issueId.toUpperCase(),
    source: logPrefix,
    data: { reason: refusal.kind, detail: refusal.detail, fix: refusal.fix },
  });
  announceVerificationFailure(issueId, 'workspace-not-worktree', message);
  return { outcome: 'error', message };
}

/**
 * True when `path` exists and holds only pre-worktree metadata (`.overdeck/`,
 * `.pan/`) or nothing. Such a directory is not a workspace yet: a review
 * request treats it as missing, so adoption or `pan workspace create` stages
 * the metadata and creates the worktree around it.
 */
export function isMetadataOnlyWorkspaceDir(path: string | undefined): boolean {
  return !!path && holdsOnlyPreWorktreeMetadata(path);
}
