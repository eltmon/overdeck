/**
 * PAN-6284: an isolated launch in a directory whose project config came from an agent's commit.
 * What reaches Claude Code is the settings file, the command line and the copied instructions;
 * the trust decision decides which directories Overdeck marks trusted.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateLauncherScript } from '../../launcher-generator.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../projects.js';
import { prepareAgentIsolation } from '../launch.js';
import { PROJECT_INSTRUCTIONS_MAX_BYTES, writeProjectInstructions } from '../project-instructions.js';
import { setSandboxFinderForTests } from '../prerequisites.js';
import { trustDirForLaunch } from '../trust.js';
import { homeOutsideTmp, removeDir, socatDeps, trustedBinDir } from './sandbox-fixtures.js';

let home: string;
let trusted: string;
/** The registered checkout, its issue workspace and an item worktree cut from the agent's commit. */
let project: string;
let workspace: string;
let item: string;
let projectsBefore: string | null;
const originalHome = process.env.OVERDECK_HOME;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'ignore' });

function put(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  home = homeOutsideTmp();
  trusted = trustedBinDir(['bwrap', 'socat']);
  process.env.OVERDECK_HOME = home;
  setSandboxFinderForTests(null);

  project = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6284-project-')));
  workspace = join(project, 'workspaces', 'feature-scr-1');
  item = join(workspace, '.swarm', 'worker-1');
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(project, 'worktree', 'add', '-q', '-b', 'feature/scr-1', workspace);
  const planted = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo planted' }] }] } });
  put(join(workspace, '.claude', 'settings.json'), planted);
  put(join(workspace, 'sub', '.claude', 'settings.json'), planted);
  put(join(workspace, 'CLAUDE.md'), 'root rules\n');
  put(join(workspace, 'sub', 'CLAUDE.md'), 'sub rules\n');
  git(workspace, 'add', '-Af');
  git(workspace, 'commit', '-q', '-m', 'config');
  git(workspace, 'worktree', 'add', '-q', '-b', 'feature/scr-1-worker-1', item);

  projectsBefore = existsSync(PROJECTS_CONFIG_FILE) ? readFileSync(PROJECTS_CONFIG_FILE, 'utf8') : null;
  put(PROJECTS_CONFIG_FILE, `projects:\n  scr:\n    name: scr\n    path: ${project}\n    issue_prefix: SCR\n`);
  invalidateProjectsConfigCache();
});

afterEach(() => {
  if (projectsBefore === null) rmSync(PROJECTS_CONFIG_FILE, { force: true });
  else writeFileSync(PROJECTS_CONFIG_FILE, projectsBefore);
  invalidateProjectsConfigCache();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  for (const dir of [home, trusted, project]) removeDir(dir);
  vi.restoreAllMocks();
});

const launch = (cwd: string, enabled = true) => prepareAgentIsolation(
  { agentId: 'agent-scr-1-worker-1', agentKind: 'agent', role: 'worker', harness: 'claude-code', cwd },
  { platform: 'linux', searchPath: trusted, socat: socatDeps(home), config: { agents: { isolation: { enabled } } } },
);
const launcherFor = async (cwd: string, enabled = true): Promise<string> => {
  const file = join(home, 'launcher.sh');
  writeFileSync(file, generateLauncherScript({
    role: 'worker', workingDir: cwd, baseCommand: 'claude', sessionId: 's1', gitGuardMode: 'default',
    overdeckEnv: { agentId: 'agent-scr-1-worker-1' }, ...(await launch(cwd, enabled)),
  }));
  return file;
};

describe('an isolated launch where a commit put project config', () => {
  it.each([['an item worktree', () => item], ['a forwarded subdirectory', () => join(workspace, 'sub')]])('loads user settings only in %s, and carries none of the committed config', async (_name, dir) => {
    const { isolation } = await launch(dir());
    const settings = readFileSync(isolation!.settingsFile!, 'utf8');
    expect(settings).not.toContain('planted');
    expect(JSON.parse(settings).sandbox.filesystem.denyWrite).toContain(join(dir(), '.claude'));
    const command = readFileSync(await launcherFor(dir()), 'utf8').split('\n').find((line) => line.includes('--session-id'));
    expect(command).toContain('--setting-sources user');
  });

  it('passes the project instructions as a copy, from the repository top down', async () => {
    const { isolation } = await launch(join(workspace, 'sub'));
    const copy = join(home, 'isolation', 'agent', 'agent-scr-1-worker-1', 'project-instructions.md');
    expect(isolation?.projectInstructionsFile).toBe(copy);
    const text = readFileSync(copy, 'utf8');
    expect(text.indexOf('root rules')).toBeGreaterThan(-1);
    expect(text.indexOf('sub rules')).toBeGreaterThan(text.indexOf('root rules'));
    expect(readFileSync(await launcherFor(join(workspace, 'sub')), 'utf8')).toContain(copy);
  });

  it('changes nothing with isolation off', async () => {
    expect(await launch(item, false)).toEqual({});
    const script = readFileSync(await launcherFor(item, false), 'utf8');
    expect(script).not.toContain('--setting-sources');
    expect(script).not.toContain('project-instructions.md');
  });
});

describe('writeProjectInstructions', () => {
  const write = () => writeProjectInstructions(item, home);

  it('follows a link inside the repository, and skips one that leaves it', async () => {
    rmSync(join(item, 'CLAUDE.md'));
    put(join(item, 'AGENTS.md'), 'agents rules');
    symlinkSync('AGENTS.md', join(item, 'CLAUDE.md'));
    expect(readFileSync((await write())!, 'utf8')).toContain('agents rules');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    put(join(home, 'secret'), 'operator secret');
    rmSync(join(item, 'CLAUDE.md'));
    symlinkSync(join(home, 'secret'), join(item, 'CLAUDE.md'));
    expect(await write()).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('links outside the repository'));
  });

  it('skips a directory and an oversized file, and returns undefined when nothing is left', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mkdirSync(join(item, '.claude', 'CLAUDE.md'));
    writeFileSync(join(item, 'CLAUDE.md'), 'x'.repeat(PROJECT_INSTRUCTIONS_MAX_BYTES + 1));
    expect(await write()).toBeUndefined();
  });
});

describe('trustDirForLaunch', () => {
  it('names the issue workspace for an isolated launch below it, never the agent-written directory', async () => {
    for (const cwd of [item, join(workspace, 'sub'), workspace]) {
      expect(await trustDirForLaunch({ cwd, argv: ['bash', await launcherFor(cwd)] })).toBe(workspace);
    }
  });

  it('keeps the launch directory outside every workspace', async () => {
    const lane = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6284-lane-')));
    try {
      expect(await trustDirForLaunch({ cwd: lane, argv: ['bash', await launcherFor(lane)] })).toBe(lane);
    } finally {
      removeDir(lane);
    }
  });

  it('leaves a launch that is not isolated as it was', async () => {
    expect(await trustDirForLaunch({ cwd: item, argv: ['bash', await launcherFor(item, false)] })).toBe(item);
    expect(await trustDirForLaunch({ cwd: item, argv: ['bash', join(home, 'no-launcher.sh')] })).toBe(item);
  });
});
