/**
 * PAN-6875: workspace creation with real git, for a single repository, a polyrepo, and a retry after a
 * setup that failed. The other creation tests stand in for git, so they cannot show that the worktree, its
 * record and the rebase guard are what a real repository needs.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

// Both read the real free space and docker; the rest of the creation runs for real.
vi.mock('../../../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/disk-floor.js')>()),
  checkDiskFloor: async () => null,
  reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => {} } }),
}));
vi.mock('../../../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' }),
  invalidateWorkspaceDiskCostMemo: () => {},
}));

import { GLOBAL_CONFIG_PATH } from '../../../../src/lib/config-yaml/defaults.js';
import { hostGitEnv } from '../../../../src/lib/git/folder-git.js';
import { getOverdeckHome } from '../../../../src/lib/paths.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../../../src/lib/projects.js';
import { issuesRepoStop } from '../../../../src/lib/projects/issues-repo.js';
import { readTicketsMark } from '../../../../src/lib/projects/tickets-mark.js';
import { createWorkspace } from '../../../../src/lib/workspace-manager/create.js';
import { addNewRepoToWorkspace } from '../../../../src/lib/workspace-manager/repos.js';
import { isWorkspaceSetupIncomplete } from '../../../../src/lib/workspace-manager/setup-marker.js';
import { upsertProjectFromConfig } from '../../../../src/lib/workspaces/writer.js';

const FEATURE = 'pan-6875';
const BRANCH = `feature/${FEATURE}`;

let odb: OverdeckTestDb;
let root: string;
let project: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A bare origin with one commit on main. */
function makeOrigin(name: string, files: Record<string, string> = {}): string {
  const origin = join(root, `${name}.git`);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(root, `${name}-seed`);
  git(root, 'clone', '-q', origin, seed);
  writeFileSync(join(seed, `${name}.txt`), `${name}\n`);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(seed, file), content);
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', name);
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  return origin;
}

/** Register the project as Overdeck has it when an issue starts: in projects.yaml and in the database. */
function register<T extends { name: string; path: string }>(config: T): T {
  writeFileSync(join(getOverdeckHome(), 'projects.yaml'), JSON.stringify({ projects: { p: config } }));
  upsertProjectFromConfig('p', config as never);
  return config;
}

const MARKER = 'marker-8064';

/** The user's settings, each with a marker where a secret is, in both homes: they differ in this file. */
function writeUserSettings(projectConfig: { name: string; path: string }): void {
  const userHome = join(root, 'home'); // HOME of this test
  const config = {
    models: { default_conversation_model: 'claude-opus-5-6', providers: { zai: { enabled: true, api_key: `${MARKER}-zai` } } },
    roles: { work: { model: 'claude-opus-5-6' } },
    background_ai: { cheap_mode: false, features: { memoryExtraction: true } }, // turns the memory hook on
    api_keys: { openai: `${MARKER}-openai` },
    tracker_keys: { linear: `${MARKER}-linear` },
  };
  const projects = { p: projectConfig, q: { name: 'Second-8064', path: join(root, 'second-8064') } };
  for (const home of [getOverdeckHome(), join(userHome, '.overdeck')]) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.yaml'), JSON.stringify(config));
    writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects }));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ key: `${MARKER}-settings` }));
  }
  // config-yaml.ts fixed its path at import, before the test database moved the home.
  mkdirSync(dirname(GLOBAL_CONFIG_PATH), { recursive: true });
  writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify(config));
  mkdirSync(join(userHome, '.claude'), { recursive: true });
  writeFileSync(join(userHome, '.claude', 'mcp.json'), JSON.stringify({ mcpServers: { x: { headers: { Authorization: `${MARKER}-mcp` } } } }));
  writeFileSync(join(userHome, '.claude', 'settings.json'), JSON.stringify({
    model: 'opus', statusLine: { command: `${MARKER}-line` }, env: { ANTHROPIC_AUTH_TOKEN: `${MARKER}-env` },
    hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: `echo ${MARKER}-hook` }] }] },
  }));
}

/** The files of the workspace outside .git whose content matches `pattern`. */
function filesWith(workspace: string, pattern: RegExp): string[] {
  return (readdirSync(workspace, { recursive: true }) as string[]).filter((path) => {
    if (path === '.git' || path.startsWith('.git/')) return false;
    const file = join(workspace, path);
    return lstatSync(file).isFile() && pattern.test(readFileSync(file, 'utf8'));
  });
}

/** The worktree at `path` is on the branch, holds the files, and refuses a rebase through the guard of `source`. */
async function expectWorktree(path: string, source: string, file: string): Promise<void> {
  expect(git(path, 'branch', '--show-current')).toBe(BRANCH);
  expect(existsSync(join(path, file))).toBe(true);
  expect(git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(join(source, '.git'));
  expect(existsSync(join(source, '.git', 'hooks', 'pre-rebase'))).toBe(true);
  expect((await hostGitEnv(path))?.GIT_WORK_TREE).toBe(path);
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6875-create-')));
  for (const [key, value] of Object.entries({
    HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  mkdirSync(join(root, 'home'));
  mkdirSync(getOverdeckHome(), { recursive: true });
  project = join(root, 'project');
});

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
  for (const name of ['projects.yaml', 'config.yaml', 'settings.json']) rmSync(join(getOverdeckHome(), name), { force: true });
  rmSync(GLOBAL_CONFIG_PATH, { force: true });
});

describe('createWorkspace with real git (PAN-6875)', () => {
  it('a single repository: the worktree, its branch and the rebase guard', async () => {
    git(root, 'clone', '-q', makeOrigin('app'), project);
    const projectConfig = register({ name: 'Test', path: project });

    const result = await createWorkspace({ projectConfig, featureName: FEATURE });

    expect(result).toMatchObject({ success: true, errors: [] });
    await expectWorktree(result.workspacePath, project, 'app.txt');
    expect(isWorkspaceSetupIncomplete(result.workspacePath)).toBe(false);
  });

  it('an ordinary project holds no key, no token and no other project (PAN-8064)', async () => {
    git(root, 'clone', '-q', makeOrigin('app'), project);
    const projectConfig = register({ name: 'Test', path: project });
    writeUserSettings(projectConfig);

    const result = await createWorkspace({ projectConfig, featureName: FEATURE });

    expect(result).toMatchObject({ success: true, errors: [] });
    expect(filesWith(result.workspacePath, new RegExp(`${MARKER}|second-8064`, 'i'))).toEqual([]);
    const settings = JSON.parse(readFileSync(join(result.workspacePath, '.claude', 'settings.json'), 'utf8'));
    expect(Object.keys(settings)).toEqual(['hooks']);
    expect(Object.keys(settings.hooks)).toEqual(['Stop']);
    expect(JSON.stringify(settings.hooks.Stop)).toContain('overdeck-memory-hook.js');
  });

  it('a workspace of Overdeck gets its config without secrets (PAN-8064)', async () => {
    git(root, 'clone', '-q', makeOrigin('app', { 'package.json': JSON.stringify({ name: '@overdeck/core', version: '0.0.0' }) }), project);
    const projectConfig = register({ name: 'Test', path: project });
    writeUserSettings(projectConfig);

    const result = await createWorkspace({ projectConfig, featureName: FEATURE });

    expect(result).toMatchObject({ success: true, errors: [] });
    expect(filesWith(result.workspacePath, new RegExp(`${MARKER}|second-8064`, 'i'))).toEqual([]);
    const copies = ['config.yaml', 'projects.yaml'].map((name) => join(result.workspacePath, '.overdeck', name));
    expect(copies.map((path) => statSync(path).mode & 0o777)).toEqual([0o600, 0o600]);
    const [config, projects] = copies.map((path) => parse(readFileSync(path, 'utf8')));
    expect(config).toEqual({
      models: { default_conversation_model: 'claude-opus-5-6', providers: { zai: { enabled: true } } },
      roles: { work: { model: 'claude-opus-5-6' } },
      background_ai: { cheap_mode: false, features: { memoryExtraction: true } },
    });
    expect(projects).toEqual({ projects: { p: { name: 'Test', path: project } } });
  });

  it('a ticket of a shared prefix keeps the project of its workspace as home (PAN-7807)', async () => {
    git(root, 'clone', '-q', makeOrigin('app'), project);
    const other = { name: 'Other', path: join(root, 'other'), issue_prefix: 'PAN' };
    const projectConfig = { name: 'Test', path: project, issue_prefix: 'PAN' };
    // projects.ts fixed its path at import, before the test database moved the home.
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    writeFileSync(PROJECTS_CONFIG_FILE, JSON.stringify({ projects: { p: projectConfig, q: other } }));
    invalidateProjectsConfigCache();
    upsertProjectFromConfig('p', projectConfig as never);
    const record = join(getOverdeckHome(), 'issue-members', `${FEATURE}.json`);

    try {
      const result = await createWorkspace({ projectConfig, featureName: FEATURE });
      expect(result).toMatchObject({ success: true, errors: [] });
      expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({ home: 'p', members: [] });

      const elsewhere = await createWorkspace({ projectConfig: other, featureName: FEATURE });
      expect(elsewhere).toMatchObject({ success: false, errors: [expect.stringContaining('PAN-6875 has the home project p')] });
      expect(existsSync(other.path)).toBe(false);
    } finally {
      rmSync(record, { force: true });
      rmSync(PROJECTS_CONFIG_FILE, { force: true });
      invalidateProjectsConfigCache();
    }
  });

  it('a single repository: a retry after a failed setup keeps the worktree and its work', async () => {
    git(root, 'clone', '-q', makeOrigin('app'), project);
    const ready = join(root, 'ready');
    const projectConfig = register({ name: 'Test', path: project, workspace_packages: [{ path: '.', build_command: `test -e ${ready}` }] });

    const failed = await createWorkspace({ projectConfig, featureName: FEATURE });
    expect(failed.success).toBe(false);
    expect(failed.errors.join(' ')).toContain('Workspace package build failed');
    expect(isWorkspaceSetupIncomplete(failed.workspacePath)).toBe(true);
    git(failed.workspacePath, 'commit', '-q', '--allow-empty', '-m', 'work');

    writeFileSync(ready, '');
    const retry = await createWorkspace({ projectConfig, featureName: FEATURE });

    expect(retry).toMatchObject({ success: true, errors: [] });
    await expectWorktree(retry.workspacePath, project, 'app.txt');
    expect(git(retry.workspacePath, 'log', '-1', '--format=%s')).toBe('work');
    expect(isWorkspaceSetupIncomplete(retry.workspacePath)).toBe(false);
  });

  it('a polyrepo: a failed member leaves the others, and a retry adds it', async () => {
    mkdirSync(project);
    git(project, 'clone', '-q', makeOrigin('api'), 'api');
    // A member can be a link to a checkout kept elsewhere.
    git(root, 'clone', '-q', makeOrigin('fe'), join(root, 'frontend-checkout'));
    const projectConfig = register({
      name: 'Test', path: project,
      workspace: { workspaces_dir: 'workspaces', type: 'polyrepo' as const, repos: [{ name: 'api', path: 'api' }, { name: 'fe', path: 'frontend' }] },
    });

    const failed = await createWorkspace({ projectConfig, featureName: FEATURE });
    expect(failed.success).toBe(false);
    expect(failed.errors.join(' ')).toContain('fe');
    await expectWorktree(join(failed.workspacePath, 'api'), join(project, 'api'), 'api.txt');
    expect(isWorkspaceSetupIncomplete(failed.workspacePath)).toBe(true);

    symlinkSync(join(root, 'frontend-checkout'), join(project, 'frontend'));
    const retry = await createWorkspace({ projectConfig, featureName: FEATURE });

    expect(retry).toMatchObject({ success: true, errors: [] });
    await expectWorktree(join(retry.workspacePath, 'api'), join(project, 'api'), 'api.txt');
    await expectWorktree(join(retry.workspacePath, 'fe'), join(root, 'frontend-checkout'), 'fe.txt');
    expect(isWorkspaceSetupIncomplete(retry.workspacePath)).toBe(false);
    expect(git(retry.workspacePath, 'status', '--porcelain', '--', 'api', 'fe')).toBe('');
  });

  describe('of a private ticket (PAN-8090)', () => {
    const split = { issue_prefix: 'PAN', github_repo: 'o/code', issues_repo: 'o/tickets' };
    const workspace = () => join(project, 'workspaces', `feature-${FEATURE}`);
    function registerSplit<T extends { name: string; path: string }>(config: T): T {
      mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
      writeFileSync(PROJECTS_CONFIG_FILE, JSON.stringify({ projects: { p: config } }));
      invalidateProjectsConfigCache();
      return register(config);
    }
    const planFilesSeen = (dir: string) => git(dir, 'status', '--porcelain', '-uall').split('\n').filter((line) => /\.pan\/|\.overdeck\//.test(line));
    function writePlan(dir: string): void {
      for (const file of ['.pan/specs/plan.json', '.overdeck/continue.json']) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), '{}');
      }
    }
    afterEach(() => {
      rmSync(PROJECTS_CONFIG_FILE, { force: true });
      rmSync(join(getOverdeckHome(), 'issue-members', `${FEATURE}.json`), { force: true });
      invalidateProjectsConfigCache();
    });

    it('a single repository: it has the mark, git sees no plan file, and a second start is not stopped', async () => {
      git(root, 'clone', '-q', makeOrigin('app'), project);
      const projectConfig = registerSplit({ name: 'Test', path: project, ...split });
      const result = await createWorkspace({ projectConfig, featureName: FEATURE });
      expect(result).toMatchObject({ success: true, errors: [] });
      await expectWorktree(result.workspacePath, project, 'app.txt');
      expect(readTicketsMark(result.workspacePath)).toEqual({ repository: 'o/tickets', createdAt: expect.any(String) });
      writePlan(result.workspacePath);
      expect(planFilesSeen(result.workspacePath)).toEqual([]);
      expect(issuesRepoStop(FEATURE)).toBeNull();
    });

    it('a single repository: a creation that fails leaves the mark, and the retry works', async () => {
      git(root, 'clone', '-q', makeOrigin('app'), project);
      const wrong = { name: 'Test', path: project, ...split, workspace: { default_branch: 'no-such-branch' } };
      const failed = await createWorkspace({ projectConfig: registerSplit(wrong) as never, featureName: FEATURE });
      expect(failed.success).toBe(false);
      expect(readTicketsMark(workspace())?.repository).toBe('o/tickets');
      expect(issuesRepoStop(FEATURE)).toBeNull();
      const retry = await createWorkspace({ projectConfig: registerSplit({ name: 'Test', path: project, ...split }), featureName: FEATURE });
      expect(retry).toMatchObject({ success: true, errors: [] });
    });

    it('several repositories: the wrapper has the mark, and git sees no plan file in any of them', async () => {
      mkdirSync(project);
      git(project, 'clone', '-q', makeOrigin('api'), 'api');
      git(project, 'clone', '-q', makeOrigin('docs'), 'docs');
      const projectConfig = registerSplit({
        name: 'Test', path: project, ...split,
        workspace: { type: 'polyrepo' as const, repos: [{ name: 'api', path: 'api' }, { name: 'docs', path: 'docs', link_type: 'symlink' as const }] },
      });
      const result = await createWorkspace({ projectConfig, featureName: FEATURE });
      expect(result).toMatchObject({ success: true, errors: [] });
      expect(readTicketsMark(result.workspacePath)?.repository).toBe('o/tickets');
      for (const dir of [result.workspacePath, join(result.workspacePath, 'api'), join(result.workspacePath, 'docs')]) writePlan(dir);
      expect(planFilesSeen(result.workspacePath)).toEqual([]);
      expect(planFilesSeen(join(result.workspacePath, 'api'))).toEqual([]);
      // The linked repository is the project's own checkout: it keeps its settings.
      expect(planFilesSeen(join(project, 'docs'))).toHaveLength(2);
    });

    it('a workspace from before issues_repo is refused and stays as it is', async () => {
      git(root, 'clone', '-q', makeOrigin('app'), project);
      const projectConfig = registerSplit({ name: 'Test', path: project, ...split });
      mkdirSync(join(workspace(), 'src'), { recursive: true });
      const result = await createWorkspace({ projectConfig, featureName: FEATURE });
      expect(result).toMatchObject({ success: false, errors: [expect.stringContaining('Remove that workspace')] });
      expect(readdirSync(workspace())).toEqual(['src']);
    });
  });

  it('a repository the project does not list yet (pan workspace add-repo --new)', async () => {
    mkdirSync(project);
    git(project, 'clone', '-q', makeOrigin('api'), 'api');
    const projectConfig = register({
      name: 'Test', path: project,
      workspace: { workspaces_dir: 'workspaces', type: 'polyrepo' as const, repos: [{ name: 'api', path: 'api' }] },
    });
    const { workspacePath } = await createWorkspace({ projectConfig, featureName: FEATURE });

    const added = await addNewRepoToWorkspace(
      { projectKey: 'p', projectConfig: projectConfig as never, featureName: FEATURE, gitUrl: makeOrigin('docs'), repoName: 'docs' } as never,
      { persistProject: ((_key: string, config: never) => { register(config); }) as never },
    );

    expect(added).toMatchObject({ success: true, errors: [] });
    await expectWorktree(join(workspacePath, 'docs'), join(project, 'docs'), 'docs.txt');
  });
});
