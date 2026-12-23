/**
 * PAN-6527: work on the source branch that the forge's PR head does not have.
 *
 * GitHub updates a PR's head some seconds after a push. A review request made
 * in that window read the old, approved head and answered "already passed" for
 * a head nobody reviewed. The workspace knows better: `git push` moves
 * `refs/remotes/origin/<source>` itself, so comparing that ref with the forge
 * head needs no network and no delay. See docs/PIPELINE-GATES.md, "The
 * head-bound review request".
 */
import { existsSync } from 'node:fs';

import { getReviewWorkspacePath } from '../overdeck/issue-projects.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import { parseRawDiffZ, pathsNeedingReview } from './bookkeeping-paths.js';
import { defaultGit, isAncestor, type GitRunner } from './factory-release-git.js';

const GIT_TIMEOUT_MS = 15_000;

export interface WorkBeyondPrHead {
  kind: 'pushed' | 'unpushed';
  branch: string;
  /** The newer tip: the pushed tip, or the local tip for `unpushed`. */
  tip: string;
}

async function workBeyondHeadIn(root: WorkspaceRepoRoot, headSha: string, includeUnpushed: boolean, git: GitRunner): Promise<WorkBeyondPrHead | null> {
  const branch = root.sourceBranch;
  const readRef = async (ref: string): Promise<string> => {
    const { stdout, code } = await git(['rev-parse', '--verify', '--quiet', ref], root.dir, GIT_TIMEOUT_MS);
    return code === 0 ? stdout.trim() : '';
  };

  const head = await readRef(`${headSha}^{commit}`);
  if (!head) return null; // Not in this clone: pushed from elsewhere, or another member's PR.

  // `=== false` is git's "no"; `null` (git could not tell) is no evidence.
  const pushed = await readRef(`refs/remotes/origin/${branch}`);
  if (pushed && pushed !== head && await isAncestor(root.dir, pushed, head, git) === false) return { kind: 'pushed', branch, tip: pushed };

  if (!includeUnpushed) return null;
  const local = await readRef(`refs/heads/${branch}`);
  if (!local || local === head || await isAncestor(root.dir, head, local, git) !== true) return null;
  // A narrow clone may lack the target ref. An unknown exclusion would invalidate the entire log.
  const target = await readRef(`refs/remotes/origin/${root.targetBranch}^{commit}`);
  const log = await git([
    'log', '--no-show-signature', '--no-merges', '--format=', '--raw', '-z', '--no-renames', '--ignore-submodules=none',
    local, `^${head}`, ...(target ? [`^${target}`] : []),
  ], root.dir, GIT_TIMEOUT_MS);
  return log.code === 0 && pathsNeedingReview(parseRawDiffZ(log.stdout)).length > 0 ? { kind: 'unpushed', branch, tip: local } : null;
}

/**
 * The work the issue's workspace proves is on the PR's branch but not in the
 * forge's PR head, or null when it proves nothing: the head is current, the
 * workspace is behind it, or the two cannot be compared. Never throws.
 * `includeUnpushed` also counts local commits with a change that needs review;
 * pass it only for a request a work agent makes (`pan review request`, `pan done`).
 */
export async function findWorkBeyondPrHead(
  issueId: string,
  pr: { headSha: string | null; headBranch: string | null },
  options: { includeUnpushed?: boolean } = {},
  deps: { roots?: WorkspaceRepoRoot[]; git?: GitRunner } = {},
): Promise<WorkBeyondPrHead | null> {
  if (!pr.headSha || !pr.headBranch) return null;
  let roots = deps.roots;
  if (!roots) {
    try {
      const workspacePath = getReviewWorkspacePath(issueId);
      if (!workspacePath || !existsSync(workspacePath)) return null;
      roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
    } catch {
      return null;
    }
  }
  for (const root of roots) {
    if (root.degradedPolyrepo || root.sourceBranch !== pr.headBranch) continue;
    // A rejected Git call leaves this root unknown. Other roots may still have the commit.
    const found = await workBeyondHeadIn(root, pr.headSha, options.includeUnpushed === true, deps.git ?? defaultGit)
      .catch(() => null);
    if (found) return found;
  }
  return null;
}
