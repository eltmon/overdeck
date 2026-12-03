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

import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { holdsOnlyPreWorktreeMetadata } from '../workspace-manager/setup-marker.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { announceVerificationFailure } from './verification-escalation.js';
import type { VerificationRunnerOutcome } from './verification-types.js';

/** Runs git with argv in `cwd`; resolves trimmed stdout; rejects on a non-zero exit. */
export type WorktreeGit = (args: readonly string[], cwd: string) => Promise<string>;

async function defaultGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await promisify(execFile)('git', [...args], { cwd, encoding: 'utf-8', timeout: 10_000 });
  return stdout.trim();
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** Why a repo root is not a worktree on its expected branch. */
export interface WorktreeMismatch {
  readonly detail: string;
  /** True when `dir` is its own worktree but on another branch or a detached HEAD. */
  readonly wrongBranch: boolean;
}

/**
 * Why `dir` is not a worktree on `expectedBranch`, or null when it is. The
 * toplevel is compared by realpath, so a symlinked projects directory still
 * matches.
 */
export async function worktreeMismatch(
  dir: string,
  expectedBranch: string,
  git: WorktreeGit = defaultGit,
): Promise<WorktreeMismatch | null> {
  let toplevel: string;
  try {
    toplevel = await git(['rev-parse', '--show-toplevel'], dir);
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { detail: `${dir} is not inside a git worktree (${why})`, wrongBranch: false };
  }
  const [want, got] = await Promise.all([realpathOrSelf(dir), realpathOrSelf(toplevel)]);
  if (got !== want) {
    return { detail: `${dir} is not its own worktree: git resolves it to the enclosing repository ${toplevel}`, wrongBranch: false };
  }
  const branch = await git(['branch', '--show-current'], dir).catch(() => '');
  if (branch !== expectedBranch) {
    return { detail: `${dir} is on ${branch || 'a detached HEAD'}, not ${expectedBranch}`, wrongBranch: true };
  }
  return null;
}

export interface WorktreeRefusal {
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
    return { detail: `no member repo worktree was found in ${workspacePath}`, fix: createFix };
  }
  const strike = basename(workspacePath).endsWith('-strike');
  for (const root of roots) {
    // A `link_type: symlink` polyrepo member is a read-only link to the
    // primary checkout and has no feature branch by design.
    if (root.isPolyrepo && await lstat(root.dir).then((stat) => stat.isSymbolicLink(), () => false)) continue;
    const expected = strike ? `strike/${issueId.toLowerCase()}` : root.sourceBranch;
    const mismatch = await worktreeMismatch(root.dir, expected, git);
    if (!mismatch) continue;
    const fix = mismatch.wrongBranch
      ? `commit or discard any changes in ${root.dir}, run \`git -C ${root.dir} switch ${expected}\`, then \`pan review request ${id}\``
      : createFix;
    return { detail: mismatch.detail, fix };
  }
  return null;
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
    data: { reason: 'not-a-worktree', detail: refusal.detail, fix: refusal.fix },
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
