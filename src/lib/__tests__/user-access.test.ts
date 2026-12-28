/**
 * PAN-7850: which of the user's tokens a process may use. HOME and OVERDECK_HOME are temp folders; the
 * environment that `applyUserAccess` changes is a plain object, never `process.env`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUserAccess } from '../env-loader.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { NO_SIGN_IN, TRACKER_VARIABLES, userAccess, userAccessLauncherLines } from '../user-access.js';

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

  it('passes on which names of the shell it left out, also through a second process, and never one of its own file', () => {
    const cli: NodeJS.ProcessEnv = { ...SHELL };
    applyUserAccess(cli);
    expect(cli.OVERDECK_SHELL_LEFT_OUT).toBe('GITHUB_TOKEN,GITHUB_REPOS,LINEAR_API_KEY');

    const dashboard: NodeJS.ProcessEnv = { ...cli };
    applyUserAccess(dashboard);
    expect(dashboard.OVERDECK_SHELL_LEFT_OUT).toBe(cli.OVERDECK_SHELL_LEFT_OUT);

    const own: NodeJS.ProcessEnv = { GITHUB_TOKEN: 'own-token' };
    applyUserAccess(own);
    expect(own).not.toHaveProperty('OVERDECK_SHELL_LEFT_OUT');

    writeConfig('user_access: [shell]\n');
    applyUserAccess(cli);
    expect(cli).not.toHaveProperty('OVERDECK_SHELL_LEFT_OUT');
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

  it('keeps the GitHub App below OVERDECK_HOME as it is written, also through a link', () => {
    const link = join(root, 'link');
    symlinkSync(ownHome, link);
    vi.stubEnv('OVERDECK_HOME', link);
    expect(userAccess()).toMatchObject({ home: ownHome, isUsersHome: false, githubAppDir: join(link, 'github-app') });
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

describe('the App folder of the modules that use it', () => {
  it.each([
    ['of the home', '', () => join(ownHome, 'github-app')],
    ['of the user with `github-app`', 'user_access: [github-app]\n', () => join(userHome, '.overdeck', 'github-app')],
  ])('is that %s', async (_whose, config, dir) => {
    writeConfig(config);
    vi.resetModules();
    const { APP_DIR } = await import('../github-app-auth.js');
    const { SMEE_URL_PATH } = await import('../smee.js');
    expect([APP_DIR, SMEE_URL_PATH]).toEqual([dir(), join(dir(), 'smee-url')]);
  });
});

/** The sign-in variables a pane of this home ends up with, from the lines of its launcher. */
function paneSignIns(env: Record<string, string> = {}): Record<string, string> {
  const names = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_CONFIG_DIR', 'GITLAB_TOKEN', 'GLAB_CONFIG_DIR'];
  const script = [...userAccessLauncherLines(), ...names.map((name) => `echo "${name}=$${name}"`)].join('\n');
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  return Object.fromEntries(out.trim().split('\n').map((line) => line.split('=')).filter(([, value]) => value));
}

describe('gh and glab of an other home', () => {
  const folders = () => ({ GH_CONFIG_DIR: join(ownHome, 'gh'), GLAB_CONFIG_DIR: join(ownHome, 'glab') });
  const applied = (env: NodeJS.ProcessEnv = {}) => {
    applyUserAccess(env);
    return env;
  };
  beforeEach(() => writeFileSync(join(ownHome, '.overdeck.env'), ''));

  it('get folders of their own, and a stand-in token without a sign-in', () => {
    const expected = { ...folders(), GH_TOKEN: NO_SIGN_IN, GITLAB_TOKEN: NO_SIGN_IN };
    expect(applied()).toEqual(expected);
    expect(paneSignIns({ GITHUB_TOKEN: 'shell', GITLAB_TOKEN: 'shell' })).toEqual(expected);
  });

  it('get no stand-in token with a sign-in in their folders', () => {
    for (const tool of ['gh', 'glab']) mkdirSync(join(ownHome, tool));
    writeFileSync(join(ownHome, 'gh', 'hosts.yml'), 'github.com:\n');
    const glabConfig = join(ownHome, 'glab', 'config.yml');
    writeFileSync(glabConfig, 'hosts:\n    gitlab.com:\n        token: !!null glpat-own\n');
    // The process that started this one had none yet.
    expect(applied({ GH_TOKEN: NO_SIGN_IN, GITLAB_TOKEN: NO_SIGN_IN })).toEqual(folders());
    expect(paneSignIns()).toEqual(folders());
    // glab writes this file by itself, without a token.
    for (const empty of ['', ' ""', ' !!null', ' # none']) {
      writeFileSync(glabConfig, `hosts:\n    gitlab.com:\n        token:${empty}\n        api_host: gitlab.com\n`);
      expect(applied(), empty).toEqual({ ...folders(), GITLAB_TOKEN: NO_SIGN_IN });
      expect(paneSignIns(), empty).toEqual({ ...folders(), GITLAB_TOKEN: NO_SIGN_IN });
    }
  });

  it('use the tokens of the env file, which never reach a launcher', () => {
    writeFileSync(join(ownHome, '.overdeck.env'), 'GITHUB_TOKEN=own-hub\nGITLAB_TOKEN=own-lab\n');
    expect(applied()).toEqual({ ...folders(), GITHUB_TOKEN: 'own-hub', GITLAB_TOKEN: 'own-lab' });
    const script = generateLauncherScript({ role: 'work', workingDir: root });
    expect(script).toContain(`unset ${TRACKER_VARIABLES.join(' ')}\n`);
    expect(script).toContain(`export GH_CONFIG_DIR='${join(ownHome, 'gh')}'\n`);
    expect(script).toContain(`export GLAB_CONFIG_DIR='${join(ownHome, 'glab')}'\n`);
    expect(script).toContain('export GH_TOKEN=overdeck-no-sign-in\n');
    expect(script).not.toMatch(/own-hub|own-lab|user-token/);
  });

  it('stay those of the user with `gh` and `glab`', () => {
    writeConfig('user_access: [gh, glab, github-app]\n');
    expect(applied()).toEqual({});
    expect(paneSignIns()).toEqual({});
  });

  it('are left alone in a sandboxed agent, and in the home of the user', () => {
    expect(applied({ OVERDECK_ISOLATED: '1' })).toEqual({ OVERDECK_ISOLATED: '1' });
    vi.stubEnv('OVERDECK_HOME', join(userHome, '.overdeck'));
    expect(applied()).not.toHaveProperty('GH_CONFIG_DIR');
    expect(userAccessLauncherLines()).toEqual([]);
    const script = generateLauncherScript({ role: 'work', workingDir: root });
    expect(script).not.toMatch(/overdeck-no-sign-in|export GH_CONFIG_DIR=|export GLAB_CONFIG_DIR=|unset GITHUB_TOKEN/);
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
