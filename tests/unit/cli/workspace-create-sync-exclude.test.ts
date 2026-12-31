/**
 * PAN-7728: `pan workspace create` hides Overdeck's .claude/ sync output from
 * git on the plain worktree path and on the `workspace_command` path, in a
 * repository that does not ignore .claude/.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  issueProjectConfig: vi.fn(),
  exitCli: vi.fn(),
  spinnerFail: vi.fn(),
  spinnerSucceed: vi.fn(),
  spinnerWarn: vi.fn(),
  hideFailure: null as string | null,
  ticketsRepository: null as string | null,
}));

vi.mock('ora', () => ({
  default: () => {
    const spinner = {
      text: '',
      start: () => spinner,
      succeed: mocks.spinnerSucceed,
      fail: mocks.spinnerFail,
      warn: mocks.spinnerWarn,
      info: () => spinner,
    };
    return spinner;
  },
}));

vi.mock('../../../src/cli/exit.js', () => ({ exitCli: mocks.exitCli }));

vi.mock('../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: mocks.issueProjectConfig }));
vi.mock('../../../src/lib/issue-home.js', () => ({ requireIssueHome: () => null, requireStartableIssue: () => null }));
vi.mock('../../../src/lib/projects.js', () => ({
  extractTeamPrefix: (id: string) => id.split('-')[0]!.toUpperCase(),
  getProjectSync: () => null,
  listProjectsSync: () => [],
  hasProjects: () => false,
  resolveProjectFromIssueSync: () => null,
}));

vi.mock('../../../src/lib/config.js', () => ({ loadConfigSync: () => ({}) }));

// SKILLS_DIR is fixed at import, so stand in for the merge with its output.
vi.mock('../../../src/lib/skills-merge.js', () => ({
  mergeSkillsIntoWorkspace: (workspacePath: string) => {
    writeSyncOutput(workspacePath);
    return { added: [], updated: [], skipped: [], overlayed: [], pruned: [], keptModified: [] };
  },
}));

vi.mock('../../../src/lib/workspace-manager/sync-exclude.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/workspace-manager/sync-exclude.js')>();
  return {
    ...actual,
    ensureWorkspaceSyncExclude: async (workspacePath: string) =>
      mocks.hideFailure === null
        ? actual.ensureWorkspaceSyncExclude(workspacePath)
        : { status: 'skipped' as const, warning: mocks.hideFailure },
  };
});

// PAN-8090: which tickets are private is a question of projects.yaml, which this file does not have.
vi.mock('../../../src/lib/projects/issues-repo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects/issues-repo.js')>()),
  markTicketsWorkspace: (workspacePath: string) => {
    if (mocks.ticketsRepository) writeTicketsMark(workspacePath, mocks.ticketsRepository);
    return mocks.ticketsRepository !== null;
  },
}));

import { readTicketsMark, writeTicketsMark } from '../../../src/lib/projects/tickets-mark.js';
import { createCommand } from '../../../src/cli/commands/workspace-create.js';

const SYNC_FILES = [
  '.claude/skills/pan-done/SKILL.md',
  '.claude/agents/pan-work-agent.md',
  '.claude/.overdeck-manifest.json',
];

let scratch: string;
let repo: string;
const savedEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function write(base: string, path: string, content: string): void {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), content);
}

function writeSyncOutput(workspacePath: string): void {
  for (const file of SYNC_FILES) write(workspacePath, file, 'overdeck\n');
}

function claudePaths(output: string): string[] {
  return output.split('\n').filter(line => line.includes('.claude/'));
}

function initRepo(path: string): void {
  git(path, 'init', '-q', '-b', 'main');
  write(path, 'README.md', 'seed\n');
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', 'seed');
}

function useWorkspaceCommand(script: string): void {
  write(repo, 'make-workspace.sh', script);
  mocks.issueProjectConfig.mockReturnValue({
    name: 'Scripted',
    path: repo,
    workspace_command: 'sh make-workspace.sh',
  });
}

describe('pan workspace create hides Overdeck sync output (PAN-7728)', () => {
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'create-sync-exclude-'));
    writeFileSync(
      join(scratch, 'gitconfig'),
      '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n',
    );
    process.env.GIT_CONFIG_GLOBAL = join(scratch, 'gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.XDG_CONFIG_HOME = join(scratch, 'xdg');
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.hideFailure = null;
    mocks.ticketsRepository = null;
    mocks.issueProjectConfig.mockReturnValue(null);
    repo = mkdtempSync(join(scratch, 'repo-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hides the sync output in a project without a workspace block', async () => {
    initRepo(repo);
    const workspace = join(repo, 'workspaces', 'feature-svc-1');

    await createCommand('SVC-1', { project: repo });

    expect(mocks.spinnerFail).not.toHaveBeenCalled();
    expect(claudePaths(git(workspace, 'status', '--porcelain', '-uall'))).toEqual([]);
    git(workspace, 'add', '-A');
    expect(claudePaths(git(workspace, 'diff', '--cached', '--name-only'))).toEqual([]);

    write(workspace, '.claude/agents/mine.md', 'mine\n');
    expect(claudePaths(git(workspace, 'status', '--porcelain', '-uall'))).toEqual(['?? .claude/agents/mine.md']);
  });

  it('hides the sync output in a worktree a workspace_command made', async () => {
    initRepo(repo);
    useWorkspaceCommand('git worktree add -q -b "feature/$1" "workspaces/feature-$1"\n');
    const workspace = join(repo, 'workspaces', 'feature-svc-2');

    await createCommand('SVC-2', {});

    expect(mocks.spinnerFail).not.toHaveBeenCalled();
    const excludesFile = git(workspace, 'config', '--worktree', '--get', 'core.excludesFile').trim();
    expect(excludesFile).toContain(join(repo, '.git', 'worktrees', 'feature-svc-2'));
    writeSyncOutput(workspace);
    expect(claudePaths(git(workspace, 'status', '--porcelain', '-uall'))).toEqual([]);
  });

  it('warns nothing when the workspace_command made a folder without a repository', async () => {
    useWorkspaceCommand('mkdir -p "workspaces/feature-$1"\n');

    await createCommand('SVC-3', {});

    expect(mocks.spinnerSucceed).toHaveBeenCalled();
    expect(mocks.spinnerWarn).not.toHaveBeenCalled();
    expect(mocks.exitCli).not.toHaveBeenCalled();
  });

  it.each<[string, string | null]>([
    ['git worktree', null],
    ['workspace_command', 'git worktree add -q -b "feature/$1" "workspaces/feature-$1"\n'],
  ])('marks the workspace of a private ticket and hides its plan files: %s (PAN-8090)', async (_way, script) => {
    initRepo(repo);
    if (script) useWorkspaceCommand(script);
    mocks.ticketsRepository = 'o/tickets';
    const workspace = join(repo, 'workspaces', 'feature-svc-5');

    await createCommand('SVC-5', script ? {} : { project: repo });

    expect(mocks.spinnerFail).not.toHaveBeenCalled();
    expect(readTicketsMark(workspace)?.repository).toBe('o/tickets');
    write(workspace, '.pan/specs/plan.json', '{}');
    expect(git(workspace, 'status', '--porcelain', '-uall')).not.toMatch(/\.pan\/|\.overdeck\//);
  });

  it('still creates the workspace when the hide fails', async () => {
    initRepo(repo);
    mocks.hideFailure = 'config is locked';

    await createCommand('SVC-4', { project: repo });

    expect(mocks.spinnerWarn).toHaveBeenCalledWith('Could not hide Overdeck sync output from git: config is locked');
    expect(mocks.spinnerSucceed).toHaveBeenCalledWith('Workspace created!');
    expect(mocks.exitCli).not.toHaveBeenCalled();
  });
});
