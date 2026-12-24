/**
 * findWorkspacePath / findAllWorkspacePaths — split out of archive-planning.ts
 * (PAN-7108) so a read-only workspace lookup doesn't drag in that module's
 * `child_process` (git mv) dependency. archive-planning.ts re-exports these;
 * import from here directly when child_process would otherwise be pulled into
 * an unrelated test's module graph (as it was into derived-issue-state.ts's).
 */
import { existsSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { isExternalReviewWorktree } from '../workspace-manager/issue-members.js';

/**
 * Find ALL workspace paths matching an issue across canonical and legacy
 * naming conventions. Returns every candidate that exists on disk, so callers
 * (especially teardown) can clean up drift where the same issue ended up with
 * both `feature-pan-XXXX` and `feature-XXXX` directories. Order is canonical
 * → legacy, so first-match callers still prefer the canonical form.
 */
export function findAllWorkspacePaths(projectPath: string, issueLower: string): string[] {
  // e.g. "pan-488" → "488" for legacy workspaces named feature-488
  const numericSuffix = issueLower.replace(/^[a-z]+-/, '');
  const workspaceRoot = join(projectPath, 'workspaces');
  const slotWorkspaces = existsSync(workspaceRoot)
    ? readdirSync(workspaceRoot).filter(name => name.startsWith(`feature-${issueLower}-slot-`)).map(name => join(workspaceRoot, name))
    : [];
  const candidates = [
    join(projectPath, 'workspaces', `feature-${issueLower}`),
    // Strike worktrees (`pan strike`) use the `-strike` suffix (PAN-1721)
    join(projectPath, 'workspaces', `feature-${issueLower}-strike`),
    join(projectPath, 'workspaces', `feature-${numericSuffix}`),
    join(projectPath, 'workspaces', issueLower),
    join(projectPath, '.worktrees', issueLower),
    join(dirname(projectPath), `feature-${issueLower}`),
    ...slotWorkspaces,
  ];
  // PAN-7003: teardown deletes what this returns; a worktree Overdeck does not own is never one.
  return candidates.filter((p) => existsSync(p) && !isExternalReviewWorktree(p));
}

/**
 * Find the workspace path for an issue.
 * Checks multiple conventional locations, including legacy numeric-suffix naming.
 * Prefer findAllWorkspacePaths when cleaning up — this only returns the first match.
 */
export function findWorkspacePath(projectPath: string, issueLower: string): string | null {
  return findAllWorkspacePaths(projectPath, issueLower)[0] ?? null;
}
