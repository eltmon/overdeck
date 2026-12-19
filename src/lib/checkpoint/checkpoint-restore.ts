/**
 * Restore a conversation's working tree to a rewind snapshot (PAN-5852 D-15, FR-5).
 *
 * Edit from here → Revert files too. The restore never moves HEAD, a branch or a
 * commit, never stashes, and never touches runtime state: every git call carries the
 * pathspec `.` plus `:(exclude)<p>` for each checkpointStateExclusions() entry.
 *
 * 1. Take a safety snapshot (`rw-pre-*`) of the current tree; without it, nothing changes.
 * 2. `git restore --source=<snapshot> --worktree --staged` — index and tree equal the snapshot.
 * 3. `git clean -fd` until `git clean -nd` prints nothing (at most 4 passes; no -x, no -ff,
 *    so ignored files and nested repositories stay).
 * 4. `git reset` — the index returns to HEAD, so every difference is unstaged and files
 *    that were untracked at capture are untracked again.
 * If 2-4 fail, 2-4 run again from the safety snapshot and the original error is thrown
 * with the safety snapshot id, which is also the operator's undo path afterwards.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gitEnvForFolder } from '../git/folder-git.js';
import { captureRewindSnapshot } from '../conversations/rewind-snapshots.js';
import { checkpointStateExclusions } from './checkpoint-manager.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const MAX_CLEAN_PASSES = 4;

export interface RestoreResult {
  /** Id of the safety snapshot under refs/pan/turn/<tmuxSession>/. */
  safetyRef: string;
}

/** A restore failed. `safetyRef` is set once the safety snapshot exists; `rolledBack` says whether the tree was put back. */
export class CheckpointRestoreError extends Error {
  readonly operation = 'restore';
  constructor(message: string, readonly safetyRef: string | null, readonly rolledBack: boolean, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CheckpointRestoreError';
  }
}

export type GitRunner = (cwd: string, args: readonly string[]) => Promise<string>;

export interface RestoreDeps {
  git?: GitRunner;
  captureSafety?: (conv: { cwd: string; tmuxSession: string }) => Promise<string | null>;
}

const defaultGit: GitRunner = async (cwd, args) => {
  const env = await gitEnvForFolder(cwd);
  const { stdout } = await execFileAsync('git', [...args], { cwd, ...(env ? { env } : {}), encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

export function restorePathspec(): string[] {
  return ['.', ...checkpointStateExclusions().map((path) => `:(exclude)${path}`)];
}

async function resolveSnapshotCommit(git: GitRunner, conv: { cwd: string; tmuxSession: string }, snapshotId: string): Promise<string> {
  const sha = (await git(conv.cwd, ['rev-parse', '--verify', '--quiet', `refs/pan/turn/${conv.tmuxSession}/${snapshotId}^{commit}`])).trim();
  if (!sha) throw new Error(`Snapshot ${snapshotId} does not exist`);
  return sha;
}

async function hasHead(git: GitRunner, cwd: string): Promise<boolean> {
  try {
    return (await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim() !== '';
  } catch {
    return false;
  }
}

/** Steps 2-4 against one source commit. */
async function applyTree(git: GitRunner, cwd: string, commit: string): Promise<void> {
  const pathspec = restorePathspec();
  await git(cwd, ['restore', `--source=${commit}`, '--worktree', '--staged', '--', ...pathspec]);
  for (let pass = 0; pass < MAX_CLEAN_PASSES; pass += 1) {
    await git(cwd, ['clean', '-fd', '--', ...pathspec]);
    // A restored .gitignore can expose more untracked files; stop once a dry run finds none.
    if ((await git(cwd, ['clean', '-nd', '--', ...pathspec])).trim() === '') break;
  }
  if (await hasHead(git, cwd)) await git(cwd, ['reset', '--quiet', '--', ...pathspec]);
  else await git(cwd, ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', ...pathspec]);
}

export async function restoreCheckpointTree(
  conv: { cwd: string; tmuxSession: string },
  snapshotId: string,
  deps: RestoreDeps = {},
): Promise<RestoreResult> {
  const git = deps.git ?? defaultGit;
  let commit: string;
  try {
    commit = await resolveSnapshotCommit(git, conv, snapshotId);
  } catch (error) {
    throw new CheckpointRestoreError(`Could not read the snapshot: ${error instanceof Error ? error.message : String(error)}`, null, true, error);
  }

  const safetyRef = await (deps.captureSafety ?? ((target) => captureRewindSnapshot(target, { safety: true })))(conv);
  if (!safetyRef) throw new CheckpointRestoreError('Could not take a safety snapshot of the current files, so nothing was restored.', null, true);
  const safetyCommit = await resolveSnapshotCommit(git, conv, safetyRef).catch(() => null);
  if (!safetyCommit) throw new CheckpointRestoreError('The safety snapshot could not be read back, so nothing was restored.', safetyRef, true);

  try {
    await applyTree(git, conv.cwd, commit);
    return { safetyRef };
  } catch (error) {
    let rolledBack = true;
    try {
      await applyTree(git, conv.cwd, safetyCommit);
    } catch (rollbackError) {
      rolledBack = false;
      console.error(`[checkpoint-restore] Rollback to ${safetyRef} failed in ${conv.cwd}:`, rollbackError);
    }
    throw new CheckpointRestoreError(error instanceof Error ? error.message : String(error), safetyRef, rolledBack, error);
  }
}
