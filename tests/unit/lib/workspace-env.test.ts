/**
 * PAN-5062 WI-3: parseWorkspaceEnv, readWorkspaceEnv, loadWorkspaceEnvForProject
 * workspaceEnvForLaunch and workspaceEnvLauncherLines.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const homedirMock = vi.hoisted(() => ({ current: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => homedirMock.current || actual.homedir() };
});

import {
  loadWorkspaceEnvForProject,
  parseWorkspaceEnv,
  readWorkspaceEnv,
  workspaceEnvForLaunch,
  workspaceEnvLauncherLines,
} from '../../../src/lib/workspace-env.js';
import type { ProjectConfig } from '../../../src/lib/workspace-config.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pan-5062-workspace-env-'));
  tempDirs.push(dir);
  return dir;
}

function projectConfig(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'proj',
    path: '/tmp/proj-does-not-matter',
    ...overrides,
  };
}

afterEach(() => {
  homedirMock.current = '';
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseWorkspaceEnv', () => {
  it('skips comments and blanks, unquotes values, keeps a literal URL, and drops reserved keys', () => {
    const content = [
      '# a comment',
      '',
      'export DBT_SCHEMA="dev_min_574"',
      "SINGLE='quoted'",
      'URL=http://x?a=1&b=2',
      'OVERDECK_AGENT_ID=abc123',
      'PATH=/usr/bin',
      'HOME=/home/user',
    ].join('\n');

    expect(parseWorkspaceEnv(content)).toEqual({
      DBT_SCHEMA: 'dev_min_574',
      SINGLE: 'quoted',
      URL: 'http://x?a=1&b=2',
    });
  });
});

describe('readWorkspaceEnv', () => {
  it('returns {} when .env is missing', () => {
    const dir = makeTempDir();
    expect(readWorkspaceEnv(dir)).toEqual({});
  });

  it('parses an existing .env', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    expect(readWorkspaceEnv(dir)).toEqual({ DBT_SCHEMA: 'dev_min_574' });
  });
});

describe('loadWorkspaceEnvForProject', () => {
  it('returns {} when the project has not opted in', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    expect(loadWorkspaceEnvForProject(projectConfig(), dir)).toEqual({});
  });

  it('returns {} when workspacePath equals project.path even with load: true', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    const project = projectConfig({ path: dir, workspace: { env: { load: true } } });
    expect(loadWorkspaceEnvForProject(project, dir)).toEqual({});
  });

  it('returns the parsed map when load is true and workspacePath differs from project.path', () => {
    const projectPath = makeTempDir();
    const workspacePath = makeTempDir();
    writeFileSync(join(workspacePath, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    const project = projectConfig({ path: projectPath, workspace: { env: { load: true } } });
    expect(loadWorkspaceEnvForProject(project, workspacePath)).toEqual({ DBT_SCHEMA: 'dev_min_574' });
  });

  it('returns {} when project.path reaches the same directory through a symlink', () => {
    const realDir = makeTempDir();
    writeFileSync(join(realDir, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    const parent = makeTempDir();
    const linkedPath = join(parent, 'linked-project');
    symlinkSync(realDir, linkedPath, 'dir');
    const project = projectConfig({ path: linkedPath, workspace: { env: { load: true } } });

    expect(loadWorkspaceEnvForProject(project, realDir)).toEqual({});
  });
});

describe('workspaceEnvForLaunch and workspaceEnvLauncherLines', () => {
  it('returns {} when there is no .env in workingDir, any ancestor, or no project is found', () => {
    const dir = makeTempDir();
    const findProject = vi.fn(() => null);
    expect(workspaceEnvForLaunch(dir, findProject)).toEqual({});
    expect(findProject).toHaveBeenCalledWith(dir);
  });

  it('finds .env in an ancestor workspace root when launched from a polyrepo subdirectory', () => {
    const projectPath = makeTempDir();
    const workspaceRoot = join(projectPath, 'workspaces', 'feature-pan-1');
    const subdir = join(workspaceRoot, 'frontend');
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(workspaceRoot, '.env'), 'DBT_SCHEMA=dev_pan_1\n');
    const project = projectConfig({ path: projectPath, workspace: { env: { load: true } } });
    const findProject = vi.fn(() => project);

    const lines = workspaceEnvLauncherLines(workspaceEnvForLaunch(subdir, findProject));

    expect(lines).toContain("export DBT_SCHEMA='dev_pan_1'");
  });

  it('never climbs past a `~/…` project path to an unrelated ancestor .env', () => {
    const outer = makeTempDir();
    writeFileSync(join(outer, '.env'), 'STRAY=from_outside_project\n');
    const projectPath = join(outer, 'proj');
    const subdir = join(projectPath, 'workspaces', 'feature-pan-1', 'frontend');
    mkdirSync(subdir, { recursive: true });
    homedirMock.current = outer;
    const project = projectConfig({ path: '~/proj', workspace: { env: { load: true } } });
    const findProject = vi.fn(() => project);

    expect(workspaceEnvForLaunch(subdir, findProject)).toEqual({});
  });

  it('never climbs into the project checkout\'s own .env', () => {
    const projectPath = makeTempDir();
    writeFileSync(join(projectPath, '.env'), 'DBT_SCHEMA=should_not_leak\n');
    const subdir = join(projectPath, 'workspaces', 'feature-pan-1', 'frontend');
    mkdirSync(subdir, { recursive: true });
    const project = projectConfig({ path: projectPath, workspace: { env: { load: true } } });
    const findProject = vi.fn(() => project);

    expect(workspaceEnvForLaunch(subdir, findProject)).toEqual({});
  });

  it('shell-quotes a value with a single quote, an ampersand and a space, and round-trips through bash', async () => {
    const workspacePath = makeTempDir();
    const tricky = "o'brien & co";
    writeFileSync(join(workspacePath, '.env'), `DBT_SCHEMA=dev_min_574\nTRICKY=${tricky}\n`);
    const project = projectConfig({ path: '/tmp/elsewhere', workspace: { env: { load: true } } });
    const findProject = vi.fn(() => project);

    const lines = workspaceEnvLauncherLines(workspaceEnvForLaunch(workspacePath, findProject));

    expect(lines).toContain("export DBT_SCHEMA='dev_min_574'");
    const trickyLine = lines.find(l => l.startsWith('export TRICKY='));
    expect(trickyLine).toBeDefined();

    const { stdout } = await execFileAsync('bash', ['-c', `${trickyLine}; printf '%s' "$TRICKY"`]);
    expect(stdout).toBe(tricky);
  });

  it('returns {} instead of throwing when findProject rejects (e.g. malformed projects.yaml)', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.env'), 'DBT_SCHEMA=dev_min_574\n');
    const findProject = vi.fn(() => { throw new Error('malformed projects.yaml'); });

    expect(workspaceEnvForLaunch(dir, findProject)).toEqual({});
  });
});
