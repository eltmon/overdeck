/**
 * The review door's dirty-tree check, extracted from review-pipeline.ts.
 *
 * Reviewers only see committed HEAD, so a review request on a tree with
 * uncommitted tracked changes is refused. PAN-5881: the check runs in every
 * member repo root (`resolveWorkspaceRepoRoots`), because a polyrepo workspace
 * path is the wrapper directory, which is not a git repository. The caller
 * passes how to read a member's status (local, or over fly ssh), so this
 * module does not import ../workspaces.js, which imports review-pipeline.ts.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveWorkspaceRepoRoots } from '../../../../lib/project-repos.js';

const execAsync = promisify(exec);

export const TREE_STATUS_CMD = 'git status --porcelain -uno';

/** Prints `TREE_STATUS_CMD` for a repo dir; throws when it cannot. */
export type TreeStatusReader = (dir: string) => Promise<string>;

export const readLocalTreeStatus: TreeStatusReader = async (dir) =>
  (await execAsync(TREE_STATUS_CMD, { cwd: dir, encoding: 'utf-8' })).stdout;

/** The first member repo that blocks review, and why. */
type TreeBlocker =
  | { dir: string; state: 'dirty' }
  | { dir: string; state: 'unreadable'; detail: string };

/** One line from a failed command: its stderr when there is one, else its message. */
function firstErrorLine(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim()
    ? stderr
    : err instanceof Error ? err.message : String(err);
  return text.trim().split('\n')[0] ?? '';
}

/**
 * `failClosed` (PAN-4622): an unreadable tree, or repo roots that cannot be
 * resolved, block review; without it they are skipped as clean.
 */
async function findTreeBlocker(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  failClosed: boolean,
): Promise<TreeBlocker | null> {
  let roots: ReturnType<typeof resolveWorkspaceRepoRoots>;
  try {
    roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  } catch (err) {
    return failClosed
      ? { dir: workspacePath, state: 'unreadable', detail: `could not resolve its repo roots: ${firstErrorLine(err)}` }
      : null;
  }
  for (const root of roots) {
    try {
      if ((await readStatus(root.dir)).trim()) return { dir: root.dir, state: 'dirty' };
    } catch (err) {
      if (failClosed) return { dir: root.dir, state: 'unreadable', detail: firstErrorLine(err) };
    }
  }
  return null;
}

export function getDirtyWorkspaceErrorForReviewRequestStatus(
  status: string,
  workspacePath: string,
): string | null {
  // PAN-3917: there is no state plane in the workspace any more — `.pan/` is
  // tracked repo content the agent commits itself (FR-2). So any dirt is the
  // agent's uncommitted work, and reviewers only ever see committed HEAD.
  if (!status.trim()) {
    return null;
  }

  return dirtyHint(workspacePath);
}

function dirtyHint(dir: string): string {
  return `Workspace has uncommitted changes. Commit the changes, explicitly discard them, or surface them to the operator before requesting review:\ncd ${dir}\ngit status`;
}

/** The door's refusal text: names the blocking member, with the fix for dirt. */
export async function getDirtyWorkspaceErrorForReviewRequest(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  failClosed = false,
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, failClosed);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? dirtyHint(blocker.dir)
    : `Could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}

/**
 * The resumed dispatch's fail-closed check (PAN-4622), as the one-line reason
 * `confirmResumedDispatch` journals: the member path and its state.
 */
export async function getResumeDispatchTreeReason(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, true);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? `uncommitted changes in ${blocker.dir}`
    : `could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}
