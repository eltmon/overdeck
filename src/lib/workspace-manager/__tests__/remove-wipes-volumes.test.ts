/**
 * PAN-5956: removing a workspace deletes it, so it is one of the few paths
 * that asks stopWorkspaceDocker to wipe the stack's volumes.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stopWorkspaceDocker: vi.fn(async () => ({ containersFound: true, steps: ['stopped'] })),
  getContainersReferencingWorkspacePath: vi.fn(async () => [] as string[]),
  removeWorktree: vi.fn(async () => ({ success: true, message: '' })),
}));

vi.mock('../docker.js', () => ({
  stopWorkspaceDocker: mocks.stopWorkspaceDocker,
  getContainersReferencingWorkspacePath: mocks.getContainersReferencingWorkspacePath,
}));

vi.mock('../worktree-ops.js', () => ({
  releasePort: vi.fn(() => false),
  removeWorktree: mocks.removeWorktree,
}));

describe('removeWorkspace (PAN-5956)', () => {
  let projectPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    projectPath = mkdtempSync(join(tmpdir(), 'pan-5956-remove-'));
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-9999'), { recursive: true });
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('asks stopWorkspaceDocker to wipe the volumes of the workspace it deletes', async () => {
    const { removeWorkspace } = await import('../remove.js');
    await removeWorkspace({
      projectConfig: { name: 'demo', path: projectPath },
      featureName: 'pan-9999',
    });

    expect(mocks.stopWorkspaceDocker).toHaveBeenCalledWith(
      join(projectPath, 'workspaces', 'feature-pan-9999'),
      'pan-9999',
      { wipeVolumes: true },
    );
  });

  it('leaves Docker alone on a dry run', async () => {
    const { removeWorkspace } = await import('../remove.js');
    await removeWorkspace({
      projectConfig: { name: 'demo', path: projectPath },
      featureName: 'pan-9999',
      dryRun: true,
    });

    expect(mocks.stopWorkspaceDocker).not.toHaveBeenCalled();
  });
});
