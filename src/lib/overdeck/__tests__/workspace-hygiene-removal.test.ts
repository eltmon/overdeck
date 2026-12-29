/**
 * PAN-5959: the dashboard's workspace cleanup removes the workspace folder
 * through the removal door (which retries root-owned container files through
 * Docker) and stops with a 500 when that removal still fails, before it
 * deletes the branch or records the workspace as deleted. Every module that
 * reaches git, Docker, the tracker or the database is mocked; the test touches
 * only its own temp directory.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../../../tests/helpers/shared-prefix.js';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  deleteLocalBranch: vi.fn(async (..._args: unknown[]) => 'deleted' as const),
  projectRoot: { current: '' },
  removeWorkspaceDirectory: vi.fn(async (_path: string) => {}),
  teardownWorkspaceDockerByName: vi.fn(async () => ({ networkRemoved: true, steps: ['Stopped Docker stack'] })),
  archiveWorkspace: vi.fn(async () => {}),
}));

// PAN-7311: the folders here are no worktrees; tests/integration/workspace-removal.test.ts has the real question.
vi.mock('../../workspaces/removal-guard.js', () => ({ workLostByRemoval: async () => null }));
vi.mock('../../cloister/issue-closed.js', () => ({ confirmClosedForRemoval: async () => null }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  exec: mocks.exec,
}));
// PAN-6734: the local branch goes through deleteLocalBranch, never `git branch -D`.
vi.mock('../../git/branch-delete.js', () => ({ deleteLocalBranch: mocks.deleteLocalBranch }));
vi.mock('../../workspace-manager/remove-directory.js', () => ({
  removeWorkspaceDirectory: mocks.removeWorkspaceDirectory,
}));
vi.mock('../../workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: mocks.teardownWorkspaceDockerByName,
}));
vi.mock('../issue-transitions.js', () => ({
  getIssueForCleanup: vi.fn(() => ({ id: 'PAN-999959', state: 'closed' })),
  isOrphanedIssue: vi.fn(() => true),
  runDestructiveIssueLifecycle: vi.fn(),
}));
vi.mock('../../issue-project-path.js', () => ({ issueProjectPath: () => mocks.projectRoot.current }));
vi.mock('../../workspaces/resolver.js', () => ({
  getWorkspaceForIssue: vi.fn(() => ({ id: 'ws-1', name: 'feature-pan-999959' })),
}));
vi.mock('../../workspaces/writer.js', () => ({ archiveWorkspace: mocks.archiveWorkspace }));
vi.mock('../../../dashboard/server/services/agent-projection.js', () => ({ saveAgentStateAndEmitEvent: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: vi.fn() }));
vi.mock('../../agents.js', () => ({ getAgentState: vi.fn(() => null) }));

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

/** Answers every exec; `git worktree list` reports `listed`, and `failRemove` fails `git worktree remove`. */
function stubExec(opts: { listed: string; failRemove?: boolean }): void {
  mocks.exec.mockImplementation((command: string, options: unknown, callback?: ExecCallback) => {
    const cb = (typeof options === 'function' ? options : callback) as ExecCallback | undefined;
    if (command.startsWith('git worktree list')) cb?.(null, { stdout: opts.listed, stderr: '' });
    else if (command.startsWith('git worktree remove') && opts.failRemove) cb?.(new Error('Permission denied'));
    else cb?.(null, { stdout: '', stderr: '' });
    return { on: vi.fn() };
  });
}

describe('cleanupWorkspaceForIssue workspace removal (PAN-5959)', () => {
  let root: string;
  let workspacePath: string;
  let appended: Array<Record<string, unknown>>;
  const eventStore = {
    append: (event: Record<string, unknown>) => Effect.sync(() => { appended.push(event); }),
    appendAsync: (event: Record<string, unknown>) => Effect.sync(() => { appended.push(event); }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    appended = [];
    root = mkdtempSync(join(tmpdir(), 'pan-5959-hygiene-'));
    mocks.projectRoot.current = join(root, 'project');
    workspacePath = join(mocks.projectRoot.current, 'workspaces', 'feature-pan-999959');
    mkdirSync(workspacePath, { recursive: true });
    mocks.removeWorkspaceDirectory.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true });
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function cleanup(): Promise<{ status: number; body: Record<string, unknown> }> {
    const { cleanupWorkspaceForIssue } = await import('../workspace-hygiene.js');
    const response = await cleanupWorkspaceForIssue('PAN-999959', eventStore);
    const raw = (response.body as { body?: Uint8Array } | null)?.body;
    return { status: response.status, body: JSON.parse(raw ? new TextDecoder().decode(raw) : '{}') };
  }

  function execCommands(): string[] {
    return mocks.exec.mock.calls.map(([command]) => String(command));
  }

  it('removes an unregistered workspace folder through the removal door, never a raw rm -rf', async () => {
    stubExec({ listed: '' });

    const result = await cleanup();

    expect(result.status).toBe(200);
    expect(mocks.removeWorkspaceDirectory).toHaveBeenCalledWith(workspacePath);
    expect(existsSync(workspacePath)).toBe(false);
    expect(execCommands().some((command) => command.includes(`rm -rf "${workspacePath}"`))).toBe(false);
    expect(appended.map((event) => event.type)).toContain('workspace.deleted');
  });

  it('falls back to the removal door when git worktree remove fails', async () => {
    stubExec({ listed: `worktree ${workspacePath}\n`, failRemove: true });

    const result = await cleanup();

    expect(result.status).toBe(200);
    expect(mocks.removeWorkspaceDirectory).toHaveBeenCalledWith(workspacePath);
    expect(existsSync(workspacePath)).toBe(false);
    // The stale worktree entry is pruned before the branch delete, which git
    // would otherwise refuse ("used by worktree").
    const commands = execCommands();
    const prune = commands.indexOf('git worktree prune');
    expect(prune).toBeGreaterThan(-1);
    expect(mocks.exec.mock.invocationCallOrder[prune]).toBeLessThan(mocks.deleteLocalBranch.mock.invocationCallOrder[0]!);
  });

  it('stops with a 500 when the removal fails, before the branch or the deleted event', async () => {
    stubExec({ listed: '' });
    mocks.removeWorkspaceDirectory.mockRejectedValue(new Error('Docker fallback also failed'));

    const result = await cleanup();

    expect(result.status).toBe(500);
    expect(String(result.body.error)).toContain('Docker fallback also failed');
    expect(result.body.cleanupLog).toContain(`Failed to remove directory: ${workspacePath}`);
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('wipes the caches of the stack, since the workspace and branch go too', async () => {
    stubExec({ listed: '' });

    await cleanup();

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-999959', { wipeVolumes: 'caches' });
  });

  it('refuses a ticket of a shared prefix that has no home, and removes and wipes nothing (PAN-7807)', async () => {
    const cleanupRegistry = seedSharedPrefix({ analytics: { issue_prefix: 'ACME', tracker: 'jira' }, monolith: { issue_prefix: 'ACME', tracker: 'jira' } });
    try {
      const { cleanupWorkspaceForIssue, deepWipeIssue } = await import('../workspace-hygiene.js');
      const transitions = await import('../issue-transitions.js');
      const folder = join(mocks.projectRoot.current, 'workspaces', 'feature-acme-2');
      mkdirSync(folder, { recursive: true });
      stubExec({ listed: '' });

      await expect((async () => cleanupWorkspaceForIssue('ACME-2', eventStore))()).rejects.toThrow('pan project home ACME-2');
      await expect((async () => deepWipeIssue('ACME-2', { deleteWorkspace: true }, eventStore))()).rejects.toThrow('pan project home ACME-2');

      expect(existsSync(folder)).toBe(true);
      expect(mocks.exec).not.toHaveBeenCalled();
      expect(mocks.teardownWorkspaceDockerByName).not.toHaveBeenCalled();
      expect(transitions.runDestructiveIssueLifecycle).not.toHaveBeenCalled();
      expect(appended).toEqual([]);
    } finally {
      cleanupRegistry();
    }
  });
});
