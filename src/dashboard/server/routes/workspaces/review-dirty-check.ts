/**
 * The review door's dirty-tree check, extracted from review-pipeline.ts.
 *
 * Reviewers only see committed HEAD, so a review request on a tree with
 * uncommitted tracked changes is refused. PAN-5881: the check runs in every
 * member repo root (`resolveWorkspaceRepoRoots`), because a polyrepo workspace
 * path is the wrapper directory, which is not a git repository. The caller
 * passes how to read a member's status (local, or over fly ssh), so this
 * module does not import ../workspaces.js, which imports review-pipeline.ts.
 *
 * PAN-5925: requests Overdeck makes itself (the resumed dispatch, and
 * deacon-lite's re-request when it carries the internal token) do not count
 * an uncommitted change to the issue's own continue file
 * (`overdeckContinueFilePath`) as dirt: Overdeck writes it, and no reviewer
 * reads it (see that function for the test agent's harmless read). Every other path still blocks, other `.pan/` files
 * included, because review inputs such as the spec are read from the working
 * tree. An agent's own request stays strict.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { gitEnvForFolder } from '../../../../lib/git/folder-git.js';
import { hasChangesBeyondContinueFile } from '../../../../lib/cloister/bookkeeping-paths.js';
import { resolveWorkspaceRepoRoots } from '../../../../lib/project-repos.js';

const execAsync = promisify(exec);

export const TREE_STATUS_CMD = 'git status --porcelain -uno --ignore-submodules=dirty';

/** Prints `TREE_STATUS_CMD` for a repo dir; throws when it cannot. */
export type TreeStatusReader = (dir: string) => Promise<string>;

export const readLocalTreeStatus: TreeStatusReader = async (dir) => {
  const env = await gitEnvForFolder(dir); // PAN-6850: never through the folder's own .git
  return (await execAsync(TREE_STATUS_CMD, { cwd: dir, encoding: 'utf-8', ...(env ? { env } : {}) })).stdout;
};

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
 * `ignoreContinueFile` (PAN-5925): an uncommitted change to the issue's own
 * continue file does not count as dirt; any other change still does.
 */
async function findTreeBlocker(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  failClosed: boolean,
  ignoreContinueFile = false,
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
      const status = await readStatus(root.dir);
      const dirty = ignoreContinueFile ? hasChangesBeyondContinueFile(status, issueId) : Boolean(status.trim());
      if (dirty) return { dir: root.dir, state: 'dirty' };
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
  // PAN-5925: this strict reading is the agent's door. Requests Overdeck makes
  // itself (the resumed dispatch, deacon-lite's re-request) skip only the
  // issue's own continue file, through `hasChangesBeyondContinueFile`.
  if (!status.trim()) {
    return null;
  }

  return dirtyHint(workspacePath);
}

function dirtyHint(dir: string): string {
  return `Workspace has uncommitted changes. Commit the changes, explicitly discard them, or surface them to the operator before requesting review:\ncd ${dir}\ngit status`;
}

/**
 * The door's refusal text: names the blocking member, with the fix for dirt.
 * `ignoreContinueFile` (PAN-5925) is for requests Overdeck makes itself
 * (deacon-lite's re-request with the internal token); an agent's own request
 * stays strict.
 */
export async function getDirtyWorkspaceErrorForReviewRequest(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  options: { failClosed?: boolean; ignoreContinueFile?: boolean } = {},
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, options.failClosed ?? false, options.ignoreContinueFile ?? false);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? dirtyHint(blocker.dir)
    : `Could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}

/**
 * The resumed dispatch's fail-closed check (PAN-4622), as the one-line reason
 * `confirmResumedDispatch` journals: the member path and its state.
 * PAN-5925: an uncommitted change to the issue's own continue file is not
 * dirt here. Overdeck writes it itself (a resume appends to
 * `.pan/continues/<issue>.xbrief.json`), and no reviewer reads it.
 */
export async function getResumeDispatchTreeReason(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, true, true);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? `uncommitted changes in ${blocker.dir}`
    : `could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}
