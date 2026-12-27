/**
 * PAN-7457: the settings each pipeline role adds to a Claude Code launch.
 * Real catalog, settings files and override resolution on a temp home; the
 * project and the stored override layers are mocked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ layers: vi.fn(), project: vi.fn(), projectKey: vi.fn() }));

vi.mock('../store.js', () => ({ loadSkillOverrideLayers: mocks.layers }));
vi.mock('../issue-file.js', () => ({ findProject: mocks.project }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectKeyForCwdAsync: mocks.projectKey,
}));

import { CORE_SKILLS } from '../resolve.js';
import { resolveRoleLaunchSettings, roleSettingsJson } from '../role-launch.js';
import { CLAUDE_BUILTIN_SKILLS, launchPipelineRole, ROLE_SKILLS, type PipelineRole } from '../role-profile.js';

const LINEAR = { serverUrl: 'https://mcp.linear.app/*' };
const JIRA = { serverUrl: 'https://mcp.atlassian.com/*' };
const ROLES = Object.keys(ROLE_SKILLS) as PipelineRole[];

let home: string;
let cwd: string;
let prevHome: string | undefined;

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function skill(root: string, name: string, frontmatter = ''): void {
  write(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: about ${name}\n${frontmatter}---\n`);
}

const nameOnly = async (role: PipelineRole = 'work', hidden: string[] = []) =>
  (await resolveRoleLaunchSettings({ cwd }, role, hidden)).nameOnly;
const denied = async () => (await resolveRoleLaunchSettings({ cwd }, 'work', [])).deniedMcpServers;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'role-launch-home-'));
  cwd = join(home, 'project');
  mkdirSync(cwd);
  prevHome = process.env.HOME;
  process.env.HOME = home;
  mocks.layers.mockResolvedValue({ global: {} });
  mocks.projectKey.mockResolvedValue('demo');
  mocks.project.mockResolvedValue({ name: 'demo', path: cwd, github_repo: 'a/b' });
  for (const name of [...CORE_SKILLS, ...Object.values(ROLE_SKILLS).flat(), 'grilling', 'music']) {
    skill(join(home, '.claude', 'skills'), name);
  }
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('launchPipelineRole', () => {
  it('names the six pipeline roles, on a start and on a resume', () => {
    expect([...ROLES].sort()).toEqual(['plan', 'review', 'sequencer', 'test', 'work', 'worker']);
    for (const role of ROLES) {
      expect(launchPipelineRole({ role })).toBe(role);
      expect(launchPipelineRole({ role, spawnMode: 'resume' })).toBe(role);
    }
  });

  it('is undefined for a conversation, a remote launch and any other role', () => {
    expect(launchPipelineRole({ role: 'work', spawnMode: 'conversation' })).toBeUndefined();
    expect(launchPipelineRole({ role: 'work', spawnMode: 'remote' })).toBeUndefined();
    for (const role of ['strike', 'ship', 'flywheel', 'knowledge', 'toString', undefined]) {
      expect(launchPipelineRole({ role })).toBeUndefined();
    }
  });
});

describe('name-only skills', () => {
  it.each(ROLES)('for %s, covers every skill except the core skills and its own list', async (role) => {
    const names = await nameOnly(role);
    for (const name of [...CORE_SKILLS, ...ROLE_SKILLS[role]]) expect(names).not.toContain(name);
    expect(names).toEqual(expect.arrayContaining(['grilling', 'music', ...CLAUDE_BUILTIN_SKILLS]));
    const others = Object.values(ROLE_SKILLS).flat().filter(name => !ROLE_SKILLS[role].includes(name));
    expect(names).toEqual(expect.arrayContaining(others));
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it('leaves out a hidden skill, a project skill and one that only a person can run', async () => {
    skill(join(cwd, '.pan', 'skills'), 'team-rules');
    skill(join(home, '.claude', 'skills'), 'by-hand', 'disable-model-invocation: true\n');
    const names = await nameOnly('work', ['music']);
    expect(names).toContain('grilling');
    for (const name of ['music', 'team-rules', 'by-hand']) expect(names).not.toContain(name);
  });

  it.each(['global', 'project', 'issue'])('leaves out a skill set on at the %s level', async (level) => {
    mocks.layers.mockResolvedValue({ global: {}, [level]: { grilling: true } });
    const names = await nameOnly();
    expect(names).not.toContain('grilling');
    expect(names).toContain('music');
  });

  it.each([
    ['the user settings', () => join(home, '.claude', 'settings.json')],
    ['the project settings', () => join(cwd, '.claude', 'settings.json')],
    ['the local project settings', () => join(cwd, '.claude', 'settings.local.json')],
  ])('leaves out a skill named in %s', async (_label, path) => {
    write(path(), JSON.stringify({ skillOverrides: { grilling: 'off' } }));
    const names = await nameOnly();
    expect(names).not.toContain('grilling');
    expect(names).toContain('music');
  });

  it('throws on a settings file it cannot read, so the caller starts without role settings', async () => {
    write(join(home, '.claude', 'settings.json'), '{broken');
    await expect(nameOnly()).rejects.toThrow();
  });
});

describe('denied tracker servers', () => {
  it.each([
    ['GitHub', { github_repo: 'a/b' }, [LINEAR, JIRA]],
    ['Jira', { tracker: 'jira', github_repo: 'a/b' }, [LINEAR]],
    ['Linear with a github_repo', { tracker: 'linear', github_repo: 'a/b' }, [JIRA]],
    ['no known tracker', {}, []],
  ])('with %s', async (_label, config, expected) => {
    mocks.project.mockResolvedValue({ name: 'demo', path: cwd, ...config });
    expect(await denied()).toEqual(expected);
  });

  it('denies nothing without a project', async () => {
    mocks.projectKey.mockResolvedValue(null);
    expect(await denied()).toEqual([]);
    expect(mocks.project).not.toHaveBeenCalled();
  });

  it("never denies a server that the project's mcp_servers declares", async () => {
    mocks.project.mockResolvedValue({
      name: 'demo', path: cwd, github_repo: 'a/b',
      mcp_servers: [{ confluence: { type: 'http', url: 'https://mcp.atlassian.com/v1/sse' } }],
    });
    expect(await denied()).toEqual([LINEAR]);
  });
});

describe('roleSettingsJson', () => {
  it('holds only name-only entries for the role, and off for a skill set off', async () => {
    mocks.layers.mockResolvedValue({ global: { music: false } });
    const settings = JSON.parse(await roleSettingsJson({ cwd }, 'worker')) as { skillOverrides: Record<string, string>; deniedMcpServers: unknown };
    const { music, ...rest } = settings.skillOverrides;
    expect(music).toBe('off');
    expect(new Set(Object.values(rest))).toEqual(new Set(['name-only']));
    expect(rest['workflow-authoring']).toBe('name-only');
    expect(settings.deniedMcpServers).toEqual([LINEAR, JIRA]);
  });
});
