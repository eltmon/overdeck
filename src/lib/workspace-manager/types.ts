import type { ProjectConfig } from '../workspace-config.js';

export const PRE_WORKTREE_METADATA_DIRS = new Set(['.pan', '.overdeck']);

export interface PanMigrationResult {
  /** Subdirectories migrated from .overdeck/ to .pan/ */
  migrated: string[];
  /** Subdirectories skipped because .pan/<subdir> already exists */
  skipped: string[];
  /** Errors encountered during migration */
  errors: string[];
}

/** Progress event emitted during workspace creation. */
export interface WorkspaceProgress {
  label: string;
  detail: string;
  status: 'active' | 'complete' | 'error';
}

export interface WorkspaceCreateOptions {
  projectConfig: ProjectConfig;
  featureName: string;
  startDocker?: boolean;
  dryRun?: boolean;
  /** Optional callback for streaming progress events during creation. */
  onProgress?: (event: WorkspaceProgress) => void;
  /** PAN-6944: registered member projects to attach once the home worktree exists. */
  memberProjects?: string[];
}

export interface WorkspaceCreateResult {
  success: boolean;
  workspacePath: string;
  errors: string[];
  steps: string[];
}

export interface AddReposToWorkspaceOptions {
  projectConfig: ProjectConfig;
  featureName: string;
  repoNames: string[];
  dryRun?: boolean;
}

export interface AddReposToWorkspaceResult {
  success: boolean;
  errors: string[];
  steps: string[];
}

export interface AddNewRepoToWorkspaceOptions {
  projectKey: string;
  projectConfig: ProjectConfig;
  featureName: string;
  gitUrl: string;
  repoName?: string;
  dryRun?: boolean;
}

export interface WorkspaceRemoveOptions {
  projectConfig: ProjectConfig;
  featureName: string;
  dryRun?: boolean;
}

export interface WorkspaceRemoveResult {
  success: boolean;
  errors: string[];
  steps: string[];
}

/**
 * Result of Docker container cleanup for a workspace.
 */
export interface DockerCleanupResult {
  /** Whether compose files were found (containers may or may not have been running) */
  containersFound: boolean;
  /** Human-readable log of cleanup steps taken */
  steps: string[];
}

/**
 * Result of tearing down a workspace Docker stack by project/network name,
 * independent of whether the workspace directory still exists.
 */
export interface WorkspaceDockerTeardownResult {
  /** Whether the _devnet network is confirmed absent after teardown */
  networkRemoved: boolean;
  /** Human-readable log of teardown steps taken */
  steps: string[];
  /** Devnet network names still present after teardown, if any (PAN-3049). */
  remainingNetworks?: string[];
}
