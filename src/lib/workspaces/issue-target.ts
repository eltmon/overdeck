/**
 * The branch an issue's folder is compared with (PAN-8030). It is the target of
 * the same repository that sync-main updates first, so the count on the git card
 * and its "Update from" button name one branch. Starts no process.
 */
import { resolve } from 'node:path';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { targetRefOf } from '../projects/stays-local.js';
import type { WorkspaceRow } from './types.js';

export interface IssueTarget {
  /** The name to show, e.g. `main`. */
  branch: string;
  /** What git compares with: `origin/main`, or `refs/heads/main` for a project that stays local. */
  ref: string;
}

/** Null for a folder without an issue, and when the issue's repositories cannot be read. */
export function issueTarget(workspace: Pick<WorkspaceRow, 'kind' | 'issueId' | 'path'>): IssueTarget | null {
  if (workspace.kind !== 'issue' || !workspace.issueId) return null;
  try {
    const root = resolveWorkspaceRepoRoots(workspace.issueId, workspace.path)[0];
    if (!root || resolve(root.dir) !== resolve(workspace.path)) return null;
    return { branch: root.targetBranch, ref: targetRefOf(workspace.issueId, root.targetBranch) };
  } catch {
    // A damaged membership record: the target is unknown, and the rest of the card still renders.
    return null;
  }
}
