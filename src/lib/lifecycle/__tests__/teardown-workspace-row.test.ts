/**
 * PAN-7130: teardownWorkspace archives an issue's registry row once its
 * folder is gone, whether removal happened in this run or out of band, and
 * leaves the row alone while the folder stays. Every module teardownWorkspace
 * reaches for tmux, Herdr, agent state or git is mocked, so the test touches
 * only its own temp directory and a throwaway `overdeck.db`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { getWorkspaceForIssue } from '../../workspaces/resolver.js';
import { createWorkspace, upsertProjectFromConfig } from '../../workspaces/writer.js';

const mocks = vi.hoisted(() => ({
  stopWorkspaceDocker: vi.fn(async () => ({ containersFound: true, steps: ['stopped'] })),
  workspacePath: { current: '' },
  allPaths: { current: [] as string[] },
}));

vi.mock('../../workspace-manager.js', () => ({
  stopWorkspaceDocker: mocks.stopWorkspaceDocker,
  getContainersReferencingWorkspacePath: vi.fn(async () => []),
}));
vi.mock('../archive-planning.js', () => ({
  findWorkspacePath: vi.fn(() => mocks.workspacePath.current),
  findAllWorkspacePaths: vi.fn(() => mocks.allPaths.current),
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

describe('teardownWorkspace archives the registry row (PAN-7130)', () => {
  let odb: OverdeckTestDb;
  let projectPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    odb = setupOverdeckTestDb();
    projectPath = mkdtempSync(join(tmpdir(), 'pan-7130-teardown-'));
    mocks.workspacePath.current = join(projectPath, 'workspaces', 'feature-pan-8888');
    mocks.allPaths.current = [];
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
    rmSync(projectPath, { recursive: true, force: true });
  });

  function seedRow(path: string): Promise<string> {
    upsertProjectFromConfig('proj-1', { name: 'overdeck', path: projectPath });
    return createWorkspace({
      projectId: 'proj-1',
      kind: 'issue',
      name: 'feature-pan-8888',
      path,
      branchName: 'feature/pan-8888',
      issueId: 'PAN-8888',
    });
  }

  async function teardown(opts: { deleteWorkspace?: boolean } = {}) {
    const { teardownWorkspace } = await import('../teardown-workspace.js');
    return Effect.runPromise(teardownWorkspace(
      { issueId: 'PAN-8888', projectPath, projectName: 'demo' },
      opts,
    ));
  }

  it('archives the row once teardown removes the folder', async () => {
    mkdirSync(mocks.workspacePath.current, { recursive: true });
    mocks.allPaths.current = [mocks.workspacePath.current];
    const id = await seedRow(mocks.workspacePath.current);

    const results = await teardown();

    expect(existsSync(mocks.workspacePath.current)).toBe(false);
    const row = odb.raw().prepare('SELECT is_archived FROM workspaces WHERE id = ?').get(id) as { is_archived: number };
    expect(row.is_archived).toBe(1);
    const step = results.find((r) => r.step === 'teardown:workspace-row');
    expect(step?.success).toBe(true);
    expect(step?.details).toEqual(['Archived workspace row feature-pan-8888']);
  });

  it('keeps the row when deleteWorkspace is false and the folder stays', async () => {
    mkdirSync(mocks.workspacePath.current, { recursive: true });
    const id = await seedRow(mocks.workspacePath.current);

    const results = await teardown({ deleteWorkspace: false });

    expect(existsSync(mocks.workspacePath.current)).toBe(true);
    const row = odb.raw().prepare('SELECT is_archived FROM workspaces WHERE id = ?').get(id) as { is_archived: number };
    expect(row.is_archived).toBe(0);
    const step = results.find((r) => r.step === 'teardown:workspace-row');
    expect(step?.skipped).toBe(true);
  });

  it('archives a row whose folder was already gone before teardown ran', async () => {
    // The project's workspaces/ dir exists; only this feature's folder is gone.
    mkdirSync(join(projectPath, 'workspaces'), { recursive: true });
    const id = await seedRow(mocks.workspacePath.current); // never created on disk

    const results = await teardown();

    const row = odb.raw().prepare('SELECT is_archived FROM workspaces WHERE id = ?').get(id) as { is_archived: number };
    expect(row.is_archived).toBe(1);
    const step = results.find((r) => r.step === 'teardown:workspace-row');
    expect(step?.success).toBe(true);
    expect(step?.details).toEqual(['Archived workspace row feature-pan-8888']);
  });

  it('skips cleanly when there is no registry row at all', async () => {
    const results = await teardown();

    const row = getWorkspaceForIssue('PAN-8888');
    expect(row).toBeNull();
    const step = results.find((r) => r.step === 'teardown:workspace-row');
    expect(step?.skipped).toBe(true);
  });
});
