/**
 * PAN-5956: the close-out teardown deletes the workspace, so it wipes the
 * stack's volumes; a teardown that keeps the workspace never touches Docker.
 * Every module that reaches tmux, Herdr, agent state or git is mocked, so the
 * test touches only its own temp directory.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stopWorkspaceDocker: vi.fn(async () => ({ containersFound: true, steps: ['stopped'] })),
  workspacePath: { current: '' },
}));

vi.mock('../../workspace-manager.js', () => ({
  stopWorkspaceDocker: mocks.stopWorkspaceDocker,
  getContainersReferencingWorkspacePath: vi.fn(async () => []),
}));
vi.mock('../archive-planning.js', () => ({
  findWorkspacePath: vi.fn(() => mocks.workspacePath.current),
  findAllWorkspacePaths: vi.fn(() => []),
}));
vi.mock('../../tmux.js', async () => {
  const { Effect: E } = await import('effect');
  return {
    sessionExists: vi.fn(() => E.succeed(false)),
    killSession: vi.fn(() => E.void),
    listSessionNames: vi.fn(() => E.succeed([])),
  };
});
vi.mock('../../terminal-backends/launch.js', () => ({ closeIssuePanes: vi.fn(async () => []) }));
vi.mock('../../agents/agent-state.js', () => ({
  listAgentStatesSync: vi.fn(() => []),
  saveAgentStateSync: vi.fn(),
}));
vi.mock('../../mcp/agent-token.js', () => ({ revokeAgentMcpTokensForIssue: vi.fn(async () => undefined) }));
vi.mock('../../process-cwd.js', () => ({ pidsWithCwdUnder: vi.fn(async () => []) }));
vi.mock('../../workspaces/worker-worktrees.js', () => ({ reapWorkerWorktrees: vi.fn(async () => []) }));
vi.mock('../../shadow-state.js', () => ({ removeShadowState: vi.fn(() => ({ success: false })) }));
vi.mock('../../agents/state-dir-removal.js', () => ({ pruneAgentStateDir: vi.fn(async () => undefined) }));
vi.mock('../../cloister/specialists.js', () => ({ pruneSpecialistRegistryEntriesForIssue: vi.fn(() => 0) }));
vi.mock('../../checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: vi.fn(async () => 0) }));
vi.mock('../../cloister/advisory-followup-patrol.js', () => ({
  flushAdvisoryFollowupsBeforeReap: vi.fn(async () => undefined),
}));

describe('teardownWorkspace Docker volumes (PAN-5956)', () => {
  let projectPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    projectPath = mkdtempSync(join(tmpdir(), 'pan-5956-teardown-'));
    mocks.workspacePath.current = join(projectPath, 'workspaces', 'feature-pan-9999');
    mkdirSync(mocks.workspacePath.current, { recursive: true });
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  async function teardown(opts: { deleteWorkspace?: boolean }) {
    const { teardownWorkspace } = await import('../teardown-workspace.js');
    return Effect.runPromise(teardownWorkspace(
      { issueId: 'PAN-9999', projectPath, projectName: 'demo' },
      opts,
    ));
  }

  it('close-out teardown wipes the volumes of the workspace it deletes', async () => {
    await teardown({});

    expect(mocks.stopWorkspaceDocker).toHaveBeenCalledWith(mocks.workspacePath.current, 'pan-9999', { wipeVolumes: 'caches', closeOut: true });
  });

  it('says why it can name no volume when Docker cannot be read (PAN-7349)', async () => {
    const volumesUnread = 'Kept the volumes of demo-feature-pan-9999: Docker could not say what is in them';
    mocks.stopWorkspaceDocker.mockResolvedValueOnce({ containersFound: true, steps: [volumesUnread], volumesUnread } as never);
    const steps = await teardown({});
    expect(steps.find((step) => step.step === 'teardown:docker')?.details).toEqual(['Stopped Docker containers', volumesUnread]);
  });

  it('a teardown that keeps the workspace never stops its Docker stack', async () => {
    await teardown({ deleteWorkspace: false });

    expect(mocks.stopWorkspaceDocker).not.toHaveBeenCalled();
  });
});
