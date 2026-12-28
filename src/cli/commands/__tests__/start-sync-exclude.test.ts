/**
 * PAN-7728: `pan start` hides Overdeck's .claude/ sync output in an existing
 * single-repo workspace before it syncs main, which commits the dirty tree.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceRepoRoot } from '../../../lib/project-repos.js';

vi.mock('../start-constraint-warning.js', () => ({ startConstraintWarning: async () => null }));

const mocks = vi.hoisted(() => {
  const spinner = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  spinner.start.mockReturnValue(spinner);
  return {
    spinner,
    calls: [] as string[],
    wrapperRoots: null as unknown[] | null,
    resolveStartGateGit: vi.fn(),
    hideStartGateSyncOutput: vi.fn(),
    projectPath: '',
  };
});

vi.mock('ora', () => ({ default: () => mocks.spinner }));
vi.mock('../../../lib/workspaces/start-gate-git.js', () => ({
  resolveStartGateGit: mocks.resolveStartGateGit,
  hideStartGateSyncOutput: mocks.hideStartGateSyncOutput,
}));
vi.mock('../../../lib/project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/project-repos.js')>();
  return {
    ...actual,
    resolveWorkspaceRepoRoots: (issueId: string, workspacePath: string) =>
      (mocks.wrapperRoots as WorkspaceRepoRoot[] | null) ?? actual.resolveWorkspaceRepoRoots(issueId, workspacePath),
  };
});
vi.mock('../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: async (agentId: string) => ({ agentId, isRunning: false, isRunningButStuck: false }),
  assertCanStartFresh: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/work-agent-conflicts.js', () => ({ describeConflictingWorkAgents: async () => null }));
vi.mock('../../../lib/xbrief/io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/xbrief/io.js')>()),
  findPlanSync: () => null,
}));
vi.mock('../../../lib/xbrief/issue-plan-lookup.js', () => ({ findIssuePlan: async () => null }));
vi.mock('../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents.js')>()),
  getAgentState: () => null,
}));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'overdeck', projectName: 'overdeck', projectPath: mocks.projectPath, linearTeam: 'PAN' }),
  getProjectSync: () => null,
  findProjectByPath: () => null,
  listProjectsSync: () => [],
}));
// Stops `pan start` once it is past the sync.
vi.mock('../../../lib/xbrief/auto-synthesize.js', () => ({
  writeAutoStartXBrief: () => { throw new Error('__synthesized__'); },
}));
vi.mock('../../../lib/cloister/merge-agent.js', () => ({
  syncMainIntoWorkspace: async () => {
    mocks.calls.push('sync-main');
    return { success: true, alreadyUpToDate: true };
  },
}));
vi.mock('../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker-utils.js')>()),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 77 }),
}));
vi.mock('../../../lib/github-quota/run-gh.js', () => ({ runGh: async () => ({ stdout: JSON.stringify({ title: 'Fix it', body: 'B', url: 'u' }) }) }));

import { issueCommand } from '../start.js';

let root: string;
let workspace: string;

const start = () => issueCommand('PAN-77', { model: '', local: true, plan: 'skip' } as never).catch((error: Error) => error.message);
const warnings = () => mocks.spinner.warn.mock.calls.map(([line]) => String(line));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'start-sync-exclude-')));
  mocks.projectPath = root;
  workspace = join(root, 'workspaces', 'feature-pan-77');
  mkdirSync(workspace, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
  git('init', '-q', '-b', 'feature/pan-77');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');

  vi.clearAllMocks();
  mocks.spinner.start.mockReturnValue(mocks.spinner);
  mocks.calls.length = 0;
  mocks.wrapperRoots = null;
  mocks.resolveStartGateGit.mockReset().mockResolvedValue({ trusted: true });
  mocks.hideStartGateSyncOutput.mockReset().mockImplementation(async () => {
    mocks.calls.push('hide');
    return { git: { trusted: true }, syncExclude: { status: 'written' } };
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('OVERDECK_AGENT_STARTED_BY', '');
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`__exit__:${code}`); }) as never);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe('pan start hides sync output in an existing workspace (PAN-7728)', () => {
  it('hides the sync output before it syncs main', async () => {
    await start();

    expect(mocks.hideStartGateSyncOutput).toHaveBeenCalledWith('PAN-77', workspace, { trusted: true });
    expect(mocks.calls).toEqual(['hide', 'sync-main']);
  });

  it('warns when the hide fails, and still syncs', async () => {
    mocks.hideStartGateSyncOutput.mockResolvedValue({ git: { trusted: true }, syncExclude: { status: 'skipped', warning: 'config is locked' } });

    await start();

    expect(warnings()).toContain('Could not hide Overdeck sync output from git: config is locked');
    expect(mocks.calls).toEqual(['sync-main']);
  });

  it('leaves a polyrepo wrapper alone', async () => {
    mocks.wrapperRoots = [{ repoKey: 'api', dir: workspace, isPolyrepo: true, layout: 'wrapper' }];

    await start();

    expect(mocks.hideStartGateSyncOutput).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual(['sync-main']);
  });

  it('skips a workspace whose git dir is refused', async () => {
    mocks.resolveStartGateGit.mockResolvedValue({ trusted: false, reason: 'not a worktree of the checkout' });

    await start();

    expect(mocks.hideStartGateSyncOutput).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual(['sync-main']);
  });
});
