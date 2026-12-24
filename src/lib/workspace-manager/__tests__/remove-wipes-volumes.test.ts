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
  retireIssueWorkspaceRow: vi.fn(async (_issueId: string): Promise<string | null> => null),
}));

vi.mock('../docker.js', () => ({
  stopWorkspaceDocker: mocks.stopWorkspaceDocker,
  getContainersReferencingWorkspacePath: mocks.getContainersReferencingWorkspacePath,
}));

vi.mock('../worktree-ops.js', () => ({
  releasePort: vi.fn(() => false),
  removeWorktree: mocks.removeWorktree,
}));

// PAN-7130: the row archive is a leaf the reaper tests already cover end to
// end with a real db; here it is mocked, like the Docker/worktree seams.
vi.mock('../../workspaces/retire-issue-row.js', () => ({
  retireIssueWorkspaceRow: mocks.retireIssueWorkspaceRow,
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
      { wipeVolumes: 'all' },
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

  it('(PAN-7130 ac4) records the archived row in its steps when the leaf finds one', async () => {
    mocks.retireIssueWorkspaceRow.mockResolvedValue('feature-pan-9999');
    const { removeWorkspace } = await import('../remove.js');

    const result = await removeWorkspace({
      projectConfig: { name: 'demo', path: projectPath },
      featureName: 'pan-9999',
    });

    expect(mocks.retireIssueWorkspaceRow).toHaveBeenCalledWith('pan-9999');
    expect(result.steps).toContain('Archived workspace row feature-pan-9999');
  });

  it('adds no archive step when the leaf finds no row to archive', async () => {
    mocks.retireIssueWorkspaceRow.mockResolvedValue(null);
    const { removeWorkspace } = await import('../remove.js');

    const result = await removeWorkspace({
      projectConfig: { name: 'demo', path: projectPath },
      featureName: 'pan-9999',
    });

    expect(result.steps.some((step) => step.startsWith('Archived workspace row'))).toBe(false);
  });
});
