/** PAN-8064: which settings files in a workspace go, which stay, and which are named. Real git, no waiting. */
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';
import { getOverdeckHome } from '../../paths.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { recordWrittenFiles } from '../../workspaces/written-files-record.js';
import { refreshSettingsCopies, removeSettingsCopies, sweepSettingsCopies, sweepSettingsCopiesAtBoot } from '../settings-copies.js';

const CONFIG = '.overdeck/config.yaml';
const PROJECTS = '.overdeck/projects.yaml';
const SETTINGS = '.overdeck/settings.json';
const MCP = '.claude/mcp.json';
const CLAUDE = '.claude/settings.json';
/** When setup wrote `.caveman-variant`, in seconds. */
const SETUP = 1_700_000_000;

let root: string;
let project: ProjectConfig;
let workspace: string;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Writes a file, `after` seconds after `.caveman-variant`. */
function put(folder: string, path: string, content: string, after = 0.03): void {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, SETUP + after, SETUP + after);
}

function addWorkspace(name: string, config = project): string {
  const path = join(config.path, config.workspace?.workspaces_dir ?? 'workspaces', name);
  git(config.path, 'worktree', 'add', '-q', path, '-b', `feature/${name}`);
  put(path, '.claude/.caveman-variant', 'off', 0);
  return path;
}

function addProject(name: string, workspaceConfig?: ProjectConfig['workspace']): ProjectConfig {
  const path = join(root, name);
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
  return { name, path, ...(workspaceConfig ? { workspace: workspaceConfig } : {}) };
}

function register(projects: Record<string, ProjectConfig>): void {
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  saveProjectsConfig({ projects });
  invalidateProjectsConfigCache();
}

const report = (parts: object) => ({ written: [], removed: [], kept: [], errors: [], ...parts });
const putUser = (path: string, content: string): void => put(homedir(), path, content);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8064-copies-')));
  for (const [key, value] of Object.entries({
    HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  putUser(CONFIG, 'api_keys: { openai: today }\n');
  putUser(MCP, '{"mcpServers":{}}');
  project = addProject('app');
  register({ app: project });
  workspace = addWorkspace('feature-pan-1');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(join(getOverdeckHome(), 'config.yaml'), { force: true });
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe('what goes', () => {
  it('a stale copy from setup, and a copy that equals the file of today at any time', async () => {
    put(workspace, CONFIG, 'api_keys: { openai: old }\n');
    put(workspace, PROJECTS, 'projects: {}\n', 2);
    put(workspace, SETTINGS, '{}');
    put(workspace, MCP, readFileSync(join(homedir(), MCP), 'utf8'), 5_000);

    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ removed: [CONFIG, PROJECTS, SETTINGS, MCP] }) }]);
    for (const path of [CONFIG, PROJECTS, SETTINGS, MCP]) expect(existsSync(join(workspace, path))).toBe(false);
    expect(await sweepSettingsCopies()).toEqual([]);
  });

  it('a dry run says the same and changes nothing', async () => {
    putUser(CLAUDE, JSON.stringify({ env: { A: '1' } }));
    put(workspace, CONFIG, 'old: true\n');
    put(workspace, CLAUDE, JSON.stringify({ env: { A: '1' } }));

    expect(await sweepSettingsCopies({ dryRun: true })).toEqual([{ workspace, ...report({ removed: [CONFIG, `${CLAUDE} (env entries)`] }) }]);
    expect(readFileSync(join(workspace, CONFIG), 'utf8')).toBe('old: true\n');
    expect(JSON.parse(readFileSync(join(workspace, CLAUDE), 'utf8'))).toEqual({ env: { A: '1' } });
  });
});

describe('what stays and is named', () => {
  it('an edited file, a file from before setup, a link, and a file in a folder without a variant file', async () => {
    put(workspace, CONFIG, 'edited: true\n', 2.5);
    put(workspace, PROJECTS, 'earlier: true\n', -1);
    symlinkSync(join(homedir(), CONFIG), join(workspace, SETTINGS));
    const lone = addWorkspace('feature-pan-2');
    rmSync(join(lone, '.claude', '.caveman-variant'));
    put(lone, MCP, '{"mine":true}');

    expect(await sweepSettingsCopies()).toEqual([
      { workspace, ...report({ kept: [CONFIG, PROJECTS, SETTINGS] }) },
      { workspace: lone, ...report({ kept: [MCP] }) },
    ]);
    expect(lstatSync(join(workspace, SETTINGS)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(lone, MCP))).toBe(true);
  });

  it("a folder that links to the user's own ~/.overdeck: their files stay", async () => {
    symlinkSync(join(homedir(), '.overdeck'), join(workspace, '.overdeck'));

    expect(await removeSettingsCopies(workspace, project)).toEqual(report({ kept: [CONFIG] }));
    expect(existsSync(join(homedir(), CONFIG))).toBe(true);
  });

  it('every file when git is refused, with the reason, and the sweep goes on', async () => {
    put(workspace, CONFIG, 'old: true\n');
    const next = addWorkspace('feature-pan-2');
    // Host git runs only in a worktree that the project's own checkout has a record of.
    rmSync(join(project.path, '.git', 'worktrees', 'feature-pan-1'), { recursive: true });
    put(next, CONFIG, 'old: true\n');

    const reports = await sweepSettingsCopies();

    expect(reports).toEqual([
      { workspace, ...report({ kept: [CONFIG], errors: [expect.stringContaining(CONFIG)] }) },
      { workspace: next, ...report({ removed: [CONFIG] }) },
    ]);
    expect(existsSync(join(workspace, CONFIG))).toBe(true);
  });
});

describe('what stays silently', () => {
  it('a file that git tracks', async () => {
    put(workspace, CONFIG, 'project: true\n');
    put(workspace, CLAUDE, JSON.stringify({ env: { A: '1' } }));
    putUser(CLAUDE, JSON.stringify({ env: { A: '1' } }));
    git(workspace, 'add', '-f', CONFIG, CLAUDE);

    expect(await sweepSettingsCopies()).toEqual([]);
    expect(existsSync(join(workspace, CONFIG))).toBe(true);
    expect(JSON.parse(readFileSync(join(workspace, CLAUDE), 'utf8'))).toEqual({ env: { A: '1' } });
  });

  it("a file of the project's template, until somebody changes it", async () => {
    const withTemplate = { ...project, workspace: { agent: { template_dir: 'infra', copy_dirs: ['.claude'] } } } as ProjectConfig;
    register({ app: withTemplate });
    put(project.path, 'infra/.claude/mcp.json', '{"template":true}');
    put(workspace, MCP, '{"template":true}');
    await recordWrittenFiles(workspace, [MCP]);

    expect(await sweepSettingsCopies()).toEqual([]);

    putUser(MCP, '{"template":true}'); // equal to the user's, and still the template's
    expect(await sweepSettingsCopies()).toEqual([]);

    put(workspace, MCP, '{"template":false}');
    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ kept: [MCP] }) }]);
  });
});

describe('the env of .claude/settings.json', () => {
  it('loses only the entries that equal the user\'s', async () => {
    putUser(CLAUDE, JSON.stringify({ env: { SAME: 'x', OTHER: 'user' } }));
    const own = { model: 'opus', apiKeyHelper: 'helper', hooks: { Stop: [] } };
    put(workspace, CLAUDE, JSON.stringify({ ...own, env: { SAME: 'x', OTHER: 'mine', EXTRA: 'x' } }), 900);
    const mode = statSync(join(workspace, CLAUDE)).mode;

    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ removed: [`${CLAUDE} (env entries)`], kept: [CLAUDE] }) }]);
    expect(JSON.parse(readFileSync(join(workspace, CLAUDE), 'utf8'))).toEqual({ ...own, env: { OTHER: 'mine', EXTRA: 'x' } });
    expect(statSync(join(workspace, CLAUDE)).mode).toBe(mode);

    put(workspace, CLAUDE, JSON.stringify({ ...own, env: { SAME: 'x' } }));
    await sweepSettingsCopies();
    expect(JSON.parse(readFileSync(join(workspace, CLAUDE), 'utf8'))).toEqual(own);
  });

  it('names the file when an entry stays that can be an old value of the user, also when they have no env now', async () => {
    const text = JSON.stringify({ env: { SAME: 'old' } });
    put(workspace, CLAUDE, text);

    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ kept: [CLAUDE] }) }]);
    expect(readFileSync(join(workspace, CLAUDE), 'utf8')).toBe(text);

    put(project.path, 'infra/.claude/settings.json', text);
    register({ app: { ...project, workspace: { agent: { template_dir: 'infra', copy_dirs: ['.claude'] } } } as ProjectConfig });
    expect(await sweepSettingsCopies()).toEqual([]);
  });

  it('never quotes a file that is not valid JSON', async () => {
    putUser(CLAUDE, JSON.stringify({ env: { SAME: 'x' } }));
    put(workspace, CLAUDE, '{"env": marker}');

    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ kept: [CLAUDE], errors: [`${CLAUDE}: it is not valid JSON`] }) }]);
  });
});

describe('which workspaces', () => {
  it('those in workspaces_dir, and only feature folders', async () => {
    const other = addProject('other', { workspaces_dir: 'trees' });
    register({ app: project, other });
    const inTrees = addWorkspace('feature-ot-1', other);
    put(inTrees, CONFIG, 'old: true\n');
    const own = join(project.path, 'workspaces', 'my-test-home');
    put(own, CONFIG, readFileSync(join(homedir(), CONFIG), 'utf8'));

    expect((await sweepSettingsCopies()).map((entry) => entry.workspace)).toEqual([inTrees]);
    expect(existsSync(join(own, CONFIG))).toBe(true);
  });

  it('none of a project that another dashboard is responsible for', async () => {
    put(workspace, CONFIG, 'old: true\n');
    const restore = usersHomeInUse(JSON.stringify({ projects: { app: { name: 'app', path: project.path } } }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await sweepSettingsCopies()).toEqual([]);
      expect(existsSync(join(workspace, CONFIG))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('a workspace of Overdeck', () => {
  beforeEach(() => {
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: '@overdeck/core' }));
    mkdirSync(getOverdeckHome(), { recursive: true });
    writeFileSync(join(getOverdeckHome(), 'config.yaml'), 'roles: { work: { model: m } }\napi_keys: { openai: marker }\n');
  });

  it('gets the copy without secrets in place of the old one; the sweep then leaves it, and a changed one is named', async () => {
    put(workspace, CONFIG, 'api_keys: { openai: old }\n');

    expect(await sweepSettingsCopies()).toEqual([{ workspace, ...report({ removed: [CONFIG], written: [CONFIG, PROJECTS] }) }]);
    expect(readFileSync(join(workspace, CONFIG), 'utf8')).toMatch(/^# Overdeck wrote[^]*model: m\n$/);
    expect(await refreshSettingsCopies(workspace, project)).toEqual(report({ written: [CONFIG, PROJECTS] }));
    expect(await sweepSettingsCopies()).toEqual([]);

    const changed = readFileSync(join(workspace, CONFIG), 'utf8').replace('model: m', 'model: n');
    writeFileSync(join(workspace, CONFIG), changed);
    expect(await refreshSettingsCopies(workspace, project)).toEqual(report({ written: [PROJECTS], kept: [CONFIG] }));
    expect(readFileSync(join(workspace, CONFIG), 'utf8')).toBe(changed);
  });
});

it('the start of the dashboard logs what went and what stays, and no content', async () => {
  put(workspace, CONFIG, 'marker: true\n');
  put(workspace, MCP, '{"marker":true}', 60);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  await sweepSettingsCopiesAtBoot();

  const lines = log.mock.calls.flat();
  expect(lines).toEqual([
    '[overdeck] Removed 1 settings copies from 1 workspaces',
    `[overdeck] Kept settings files that Overdeck did not write or somebody changed: ${join(workspace, MCP)}`,
  ]);
});
