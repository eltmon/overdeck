/**
 * PAN-8085: "Remove workspace" looks for unsaved work before it ends the
 * agents, and once more after. Real git and the real `teardownWorkspace`: a
 * project repo with a bare origin and the issue's worktree on `feature/pan-1`,
 * whose branch is pushed. Everything that reaches tmux, Herdr, Docker, agent
 * state or the forge is mocked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../../../tests/helpers/overdeck-test-db.js';

const mocks = vi.hoisted(() => ({
  projectPath: '',
  /** Runs while the agent's pane is closed: what an agent still writes as it ends. */
  whileAgentEnds: null as null | (() => void),
  agents: [] as Array<{ id: string; issueId: string; status: string }>,
  closeIssuePanes: vi.fn(async (_issue: string): Promise<string[]> => []),
  killSession: vi.fn(),
  saveAgentStateSync: vi.fn(),
  stopWorkspaceDocker: vi.fn(async () => ({ containersFound: true, steps: ['stopped'] })),
}));

vi.mock('../../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'zzq', projectName: 'zzq', projectPath: mocks.projectPath })),
  getProjectSync: vi.fn(() => ({ name: 'zzq', path: mocks.projectPath, workspace: {} })),
}));
vi.mock('../../../../../lib/workspace/rebuild-stack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/workspace/rebuild-stack.js')>()),
  composeProjectNameForWorkspace: () => 'zzq-feature-pan-1',
}));
// As in reap-work-checks.test.ts: these fixtures' checkouts run plain git.
vi.mock('../../../../../lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/project-repos.js')>()),
  resolveWorkspaceRepoRoots: (_issueId: string, ws: string) => (
    [{ repoKey: 'pan-1', dir: ws, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false }]
  ),
}));
vi.mock('../../../../../lib/git/trusted-git-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/git/trusted-git-env.js')>()),
  registeredWorktreeGitEnv: async () => ({ ...process.env }),
}));
// No test may reach the forge.
vi.mock('../../../../../lib/lifecycle/verify-merged.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/lifecycle/verify-merged.js')>()),
  verifyBranchMergedImpl: vi.fn(async () => ({ success: false, error: 'not merged' })),
}));
vi.mock('../../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityEntryOncePortable: vi.fn(async () => undefined),
}));
vi.mock('../../../../../lib/workspace-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/workspace-manager.js')>()),
  stopWorkspaceDocker: mocks.stopWorkspaceDocker,
  getContainersReferencingWorkspacePath: vi.fn(async () => []),
}));
vi.mock('../../../../../lib/tmux.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../../lib/tmux.js')>()),
    sessionExists: vi.fn((name: string) => E.succeed(name === 'agent-pan-1')),
    killSession: vi.fn((name: string) => E.sync(() => mocks.killSession(name))),
    listSessionNames: vi.fn(() => E.succeed([])),
  };
});
vi.mock('../../../../../lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/terminal-backends/launch.js')>()),
  closeIssuePanes: mocks.closeIssuePanes,
}));
vi.mock('../../../../../lib/agents/agent-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/agents/agent-state.js')>()),
  listAgentStatesSync: vi.fn(() => mocks.agents),
  saveAgentStateSync: mocks.saveAgentStateSync,
}));
vi.mock('../../../../../lib/mcp/agent-token.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/mcp/agent-token.js')>()),
  revokeAgentMcpTokensForIssue: vi.fn(async () => undefined),
}));
vi.mock('../../../../../lib/process-cwd.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/process-cwd.js')>()),
  pidsWithCwdUnder: vi.fn(async () => []),
}));
vi.mock('../../../../../lib/workspaces/worker-worktrees.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/workspaces/worker-worktrees.js')>()),
  reapWorkerWorktrees: vi.fn(async () => []),
}));
vi.mock('../../../../../lib/shadow-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/shadow-state.js')>()),
  removeShadowState: vi.fn(() => ({ success: false })),
}));
vi.mock('../../../../../lib/agents/state-dir-removal.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/agents/state-dir-removal.js')>()),
  pruneAgentStateDir: vi.fn(async () => undefined),
}));
vi.mock('../../../../../lib/cloister/specialists.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/cloister/specialists.js')>()),
  pruneSpecialistRegistryEntriesForIssue: vi.fn(() => 0),
}));
vi.mock('../../../../../lib/checkpoint/checkpoint-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/checkpoint/checkpoint-manager.js')>()),
  pruneCheckpointRefsForAgents: vi.fn(async () => 0),
}));
vi.mock('../../../../../lib/cloister/advisory-followup-patrol.js', () => ({
  flushAdvisoryFollowupsBeforeReap: vi.fn(async () => undefined),
}));

import { _resetInternalTokenCacheForTests } from '../../../../../lib/internal-token.js';
import { whyRemovalIsRefused } from '../../../../../lib/lifecycle/teardown-gate.js';
import { teardownWorkspace } from '../../../../../lib/lifecycle/teardown-workspace.js';
import { writeFolderKeep } from '../../../../../lib/workspaces/keep-folder.js';
import { clearPendingOperation, getPendingOperation } from '../../workspaces.js';
import { uatStackActionRouteLayer } from '../uat-stack-actions.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function removeWorkspace(): Promise<{ status: number; body: { error?: string; success?: boolean } }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/workspaces/PAN-1/reap', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': 'test-dashboard-token' },
    body: '{}',
  }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(uatStackActionRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const body = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: body ? JSON.parse(new TextDecoder().decode(body)) : {} };
}

function expectNothingEnded(): void {
  expect(mocks.killSession).not.toHaveBeenCalled();
  expect(mocks.closeIssuePanes).not.toHaveBeenCalled();
  expect(mocks.saveAgentStateSync).not.toHaveBeenCalled();
  expect(mocks.stopWorkspaceDocker).not.toHaveBeenCalled();
  expect(mocks.agents.map((agent) => agent.status)).toEqual(['running']);
}

describe('Remove workspace looks for unsaved work before the agents end (PAN-8085)', () => {
  let odb: OverdeckTestDb;
  let root: string;
  let workspace: string;

  const ended = () => eventually(() => expect(getPendingOperation('PAN-1')?.status).not.toBe('running'));

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-dashboard-token';
    _resetInternalTokenCacheForTests();
    clearPendingOperation('PAN-1');
    odb = setupOverdeckTestDb();
    root = mkdtempSync(join(tmpdir(), 'pan-8085-remove-'));
    mocks.whileAgentEnds = null;
    mocks.agents = [{ id: 'agent-pan-1', issueId: 'PAN-1', status: 'running' }];
    mocks.closeIssuePanes.mockImplementation(async () => {
      mocks.whileAgentEnds?.();
      return ['agent-pan-1'];
    });

    const origin = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    mocks.projectPath = join(root, 'project');
    mkdirSync(mocks.projectPath);
    git(mocks.projectPath, 'init', '-q', '-b', 'main');
    writeFileSync(join(mocks.projectPath, 'README.md'), 'base\n');
    git(mocks.projectPath, 'add', 'README.md');
    git(mocks.projectPath, 'commit', '-q', '-m', 'base');
    git(mocks.projectPath, 'remote', 'add', 'origin', origin);
    git(mocks.projectPath, 'push', '-q', 'origin', 'main');

    workspace = join(mocks.projectPath, 'workspaces', 'feature-pan-1');
    git(mocks.projectPath, 'worktree', 'add', '-q', '-b', 'feature/pan-1', workspace);
    writeFileSync(join(workspace, 'feature.ts'), 'work\n');
    git(workspace, 'add', 'feature.ts');
    git(workspace, 'commit', '-q', '-m', 'feature work');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    teardownOverdeckTestDb(odb);
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses with an uncommitted file, and the agent still runs', async () => {
    writeFileSync(join(workspace, 'draft.ts'), 'not committed\n');

    const reply = await removeWorkspace();

    expect(reply.status).toBe(409);
    expect(reply.body.error).toMatch(/^Kept the workspace: uncommitted changes in .*draft\.ts/);
    expect(reply.body.error).toContain('No agent was stopped and nothing was deleted.');
    expect(reply.body.error).toContain('Commit and push the work');
    expect(reply.body.error).toContain('`pan workspace destroy PAN-1`; that also deletes the local branch.');
    expectNothingEnded();
    expect(existsSync(join(workspace, 'draft.ts'))).toBe(true);
    expect(getPendingOperation('PAN-1')).toBeNull();
  });

  it('ends the agent and removes a clean folder', async () => {
    const reply = await removeWorkspace();

    expect(reply.status).toBe(200);
    await ended();
    expect(getPendingOperation('PAN-1')).toMatchObject({ status: 'completed' });
    expect(mocks.closeIssuePanes).toHaveBeenCalledWith('pan-1');
    expect(mocks.saveAgentStateSync).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-pan-1', status: 'stopped' }));
    expect(existsSync(workspace)).toBe(false);
    expect(git(mocks.projectPath, 'branch', '--list', 'feature/pan-1')).toContain('feature/pan-1');
  });

  it('keeps the folder when the agent writes while it ends', async () => {
    mocks.whileAgentEnds = () => writeFileSync(join(workspace, 'late.ts'), 'written while ending\n');

    const reply = await removeWorkspace();

    expect(reply.status).toBe(200);
    await ended();
    expect(getPendingOperation('PAN-1')).toMatchObject({ status: 'failed', error: expect.stringContaining('late.ts') });
    expect(existsSync(join(workspace, 'late.ts'))).toBe(true);
  });

  it('refuses a folder that is kept on purpose', async () => {
    writeFolderKeep(workspace, new Date());

    const reply = await removeWorkspace();

    expect(reply.status).toBe(409);
    expect(reply.body.error).toBe(
      'Kept the workspace: you keep it on purpose (pan workspace unkeep PAN-1 ends that). '
      + 'No agent was stopped and nothing was deleted. Then choose Remove workspace again.',
    );
    expectNothingEnded();
    expect(existsSync(workspace)).toBe(true);
  });

  it('refuses when the records of the folder cannot be copied', async () => {
    // The journal is no unsaved work, but keepFolderRecords copies at most 200 MB of records.
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    const journal = join(workspace, '.overdeck', 'pipeline.jsonl');
    writeFileSync(journal, '');
    truncateSync(journal, 201 * 1024 * 1024);

    const reply = await removeWorkspace();

    expect(reply.status).toBe(409);
    expect(reply.body.error).toMatch(/^Kept the workspace: its records could not be copied: its records are more than 200 MB\./);
    expectNothingEnded();
  });

  it('does not refuse an issue that has only a strike folder', async () => {
    git(mocks.projectPath, 'worktree', 'move', workspace, `${workspace}-strike`);

    await expect(whyRemovalIsRefused({ issueId: 'PAN-1', projectPath: mocks.projectPath, projectName: 'zzq' })).resolves.toBeNull();
  });

  it('a teardown outside the route still ends the agents when the folder stays', async () => {
    writeFileSync(join(workspace, 'draft.ts'), 'not committed\n');

    const steps = await Effect.runPromise(teardownWorkspace(
      { issueId: 'PAN-1', projectPath: mocks.projectPath, projectName: 'zzq' },
      { deleteBranches: false },
    ));

    expect(mocks.closeIssuePanes).toHaveBeenCalledWith('pan-1');
    expect(steps.find((step) => step.step === 'teardown:work-kept')).toMatchObject({
      skipped: true,
      details: [expect.stringContaining('draft.ts')],
    });
    expect(existsSync(join(workspace, 'draft.ts'))).toBe(true);
  });
});
