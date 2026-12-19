import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, symlinkSync } from 'fs';
import { join } from 'path';
import type { WorkspaceConfig } from '../workspace-config.js';
import { createWorktree } from './worktree-ops.js';

export interface CreatePolyrepoMembersOptions {
  /** Absolute path to the project's base repo checkout. */
  projectPath: string;
  /** Absolute path to the polyrepo wrapper workspace. */
  workspacePath: string;
  workspaceConfig: WorkspaceConfig;
  featureName: string;
}

export interface CreatePolyrepoMembersResult {
  steps: string[];
  errors: string[];
}

/**
 * PAN-6135: create (or, on a resumed workspace, finish creating) each member
 * worktree/symlink of a polyrepo workspace. Idempotent per member: an already
 * present worktree or symlink is kept as-is, an empty directory left behind by
 * an earlier failed attempt is treated as absent and recreated, and a
 * non-worktree directory in a worktree member's place is refused rather than
 * silently reused.
 */
export async function createPolyrepoMembers(
  options: CreatePolyrepoMembersOptions,
): Promise<CreatePolyrepoMembersResult> {
  const { projectPath, workspacePath, workspaceConfig, featureName } = options;
  const steps: string[] = [];
  const errors: string[] = [];

  const repos = workspaceConfig.repos ?? [];
  const reposToCreate = workspaceConfig.progressive && workspaceConfig.always_include
    ? repos.filter((r) => workspaceConfig.always_include!.includes(r.name))
    : repos;

  for (const repo of reposToCreate) {
    const rawRepoPath = join(projectPath, repo.path);
    const repoPath = existsSync(rawRepoPath) ? realpathSync(rawRepoPath) : rawRepoPath;
    const targetPath = join(workspacePath, repo.name);

    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(targetPath);
    } catch (statErr: unknown) {
      if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') throw statErr;
    }

    if (existing) {
      const isEmptyLeftoverDir = existing.isDirectory() && readdirSync(targetPath).length === 0;
      if (isEmptyLeftoverDir) {
        rmdirSync(targetPath);
      } else if (repo.link_type !== 'symlink' && !existsSync(join(targetPath, '.git'))) {
        errors.push(`${repo.name}: ${targetPath} exists but is not a git worktree; move it aside and retry the workspace create`);
        continue;
      } else {
        steps.push(`Kept existing ${repo.name}`);
        continue;
      }
    }

    if (repo.link_type === 'symlink') {
      // Symlink for meta/docs repos - no git worktree, no feature branch
      try {
        symlinkSync(repoPath, targetPath);
        steps.push(`Created symlink for ${repo.name} (readonly, no feature branch)`);
      } catch (symlinkErr: unknown) {
        const message = symlinkErr instanceof Error ? symlinkErr.message : String(symlinkErr);
        errors.push(`${repo.name}: ${message}`);
      }
    } else {
      // Worktree for regular repos
      const branchPrefix = repo.branch_prefix || 'feature/';
      const branchName = `${branchPrefix}${featureName}`;
      // Per-repo default_branch overrides workspace-level, falls back to 'main'
      const defaultBranch = repo.default_branch || workspaceConfig.default_branch || 'main';

      const worktreeResult = await createWorktree(repoPath, targetPath, branchName, defaultBranch);
      if (worktreeResult.success) {
        steps.push(`Created worktree for ${repo.name}: ${branchName} (from ${defaultBranch})`);
      } else {
        errors.push(`${repo.name}: ${worktreeResult.message}`);
      }
    }
  }

  return { steps, errors };
}
