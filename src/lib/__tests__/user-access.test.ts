/**
 * PAN-7850: which of the user's tokens a process may use. HOME and OVERDECK_HOME are temp folders; the
 * environment that `applyUserAccess` changes is a plain object, never `process.env`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUserAccess } from '../env-loader.js';
import { TRACKER_VARIABLES, userAccess } from '../user-access.js';

let root: string;
let userHome: string;
let ownHome: string;

const SHELL = { GITHUB_TOKEN: 'shell-token', LINEAR_API_KEY: 'shell-key', GITHUB_REPOS: 'me/real:REAL' };

function writeConfig(text: string): void {
  writeFileSync(join(ownHome, 'config.yaml'), text);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7850-')));
  userHome = join(root, 'user');
  ownHome = join(root, 'other');
  mkdirSync(join(userHome, '.overdeck'), { recursive: true });
  mkdirSync(ownHome);
  writeFileSync(join(userHome, '.overdeck.env'), 'GITHUB_TOKEN=user-token\nLINEAR_API_KEY=user-key\nONLY_USER=1\n');
  writeFileSync(join(ownHome, '.overdeck.env'), 'GITHUB_TOKEN="own-token"\nown_name=1\n');
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('OVERDECK_HOME', ownHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('an other home', () => {
  it('takes nothing from the user by default', () => {
    expect(userAccess()).toMatchObject({
      home: ownHome, isUsersHome: false, isAnswered: false, unknownNames: [],
      envFile: join(ownHome, '.overdeck.env'), githubAppDir: join(ownHome, 'github-app'),
    });
    expect([...userAccess().takes]).toEqual([]);
  });

  it('loads only its own file', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin' };
    expect(applyUserAccess(env)).toEqual([]);
    expect(env).toMatchObject({ PATH: '/bin', GITHUB_TOKEN: 'own-token', own_name: '1' });
    expect(env).not.toHaveProperty('LINEAR_API_KEY');
    expect(env).not.toHaveProperty('ONLY_USER');
  });

  it('drops every tracker variable of the shell, returns the names and leaves the rest', () => {
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(TRACKER_VARIABLES.map((name) => [name, 'shell'])), OVERDECK_INTERNAL_TOKEN: 't', DASHBOARD_URL: 'u' };
    expect(applyUserAccess(env)).toEqual(TRACKER_VARIABLES);
    expect(Object.values(env)).not.toContain('shell');
    expect(env).toMatchObject({ GITHUB_TOKEN: 'own-token', OVERDECK_INTERNAL_TOKEN: 't', DASHBOARD_URL: 'u' });
  });

  it('leaves a variable that is set to empty empty', () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: '' };
    expect(applyUserAccess(env)).toEqual([]);
    expect(env.GITHUB_TOKEN).toBe('');
  });

  it('keeps the variables of the shell with `shell`', () => {
    writeConfig('user_access: [shell]\n');
    const env: NodeJS.ProcessEnv = { ...SHELL };
    expect(applyUserAccess(env)).toEqual([]);
    expect(env).toMatchObject(SHELL);
  });

  it('reads the file of the user instead of its own with `env-file`', () => {
    writeConfig('user_access: [env-file]\n');
    expect(userAccess().envFile).toBe(join(userHome, '.overdeck.env'));
    const env: NodeJS.ProcessEnv = {};
    applyUserAccess(env);
    expect(env).toMatchObject({ GITHUB_TOKEN: 'user-token', LINEAR_API_KEY: 'user-key' });
    expect(env).not.toHaveProperty('own_name');
  });

  it('uses the GitHub App of the user with `github-app`', () => {
    writeConfig('user_access: [github-app]\n');
    expect(userAccess().githubAppDir).toBe(join(userHome, '.overdeck', 'github-app'));
    expect(userAccess().envFile).toBe(join(ownHome, '.overdeck.env'));
  });

  it('counts `[]` as an answer, and reports names that mean nothing', () => {
    writeConfig('user_access: []\n');
    expect(userAccess()).toMatchObject({ isAnswered: true, unknownNames: [] });
    writeConfig('user_access: [gh, github, glab]\n');
    expect(userAccess()).toMatchObject({ isAnswered: true, unknownNames: ['github'] });
    expect([...userAccess().takes]).toEqual(['gh', 'glab']);
    writeConfig('user_access: env-file\n');
    expect(userAccess()).toMatchObject({ isAnswered: true, unknownNames: ['env-file'], envFile: join(ownHome, '.overdeck.env') });
  });

  it.each([
    ['does not parse', () => writeConfig('user_access: [env-file\n  x: {')],
    ['cannot be read', () => mkdirSync(join(ownHome, 'config.yaml'))],
  ])('takes nothing when its config.yaml %s', (_what, breakConfig) => {
    breakConfig();
    expect(userAccess()).toMatchObject({ isAnswered: false, envFile: join(ownHome, '.overdeck.env') });
    expect(userAccess().takes.size).toBe(0);
  });

  it('ignores user_access in the config.yaml of the user', () => {
    writeFileSync(join(userHome, '.overdeck', 'config.yaml'), 'user_access: [env-file, shell]\n');
    expect(userAccess().takes.size).toBe(0);
  });

  it('drops nothing in a sandboxed agent', () => {
    const env: NodeJS.ProcessEnv = { ...SHELL, OVERDECK_ISOLATED: '1' };
    expect(applyUserAccess(env)).toEqual([]);
    expect(env).toMatchObject({ ...SHELL, own_name: '1' });
  });
});

describe('the home of the user', () => {
  it.each([
    ['named by OVERDECK_HOME', () => join(userHome, '.overdeck')],
    ['without OVERDECK_HOME', () => ''],
    ['reached through a link', () => { symlinkSync(join(userHome, '.overdeck'), join(root, 'link')); return join(root, 'link'); }],
  ])('uses everything, %s', (_how, home) => {
    vi.stubEnv('OVERDECK_HOME', home());
    writeFileSync(join(userHome, '.overdeck', 'config.yaml'), 'user_access: []\n');
    expect(userAccess()).toMatchObject({ isUsersHome: true, envFile: join(userHome, '.overdeck.env'), githubAppDir: join(userHome, '.overdeck', 'github-app') });
    expect(userAccess().takes.size).toBe(5);
    const env: NodeJS.ProcessEnv = { ...SHELL };
    expect(applyUserAccess(env)).toEqual([]);
    expect(env).toMatchObject({ ...SHELL, ONLY_USER: '1' });
  });
});

describe('an env file that cannot be read', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    rmSync(join(ownHome, '.overdeck.env'));
  });

  it('is silent when there is none', () => {
    applyUserAccess({});
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns outside a sandbox and is silent inside one', () => {
    // A folder fails the read for every user, root included.
    mkdirSync(join(ownHome, '.overdeck.env'));
    applyUserAccess({ OVERDECK_ISOLATED: '1' });
    expect(warn).not.toHaveBeenCalled();
    applyUserAccess({});
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain(join(ownHome, '.overdeck.env'));
  });
});
