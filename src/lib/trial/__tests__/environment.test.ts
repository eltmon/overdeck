import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trialEnvironment, writeTrialXdgOpen } from '../environment.js';

const SECRETS = {
  ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x', GITHUB_TOKEN: 'x', GH_TOKEN: 'x', LINEAR_API_KEY: 'x', AWS_SECRET_ACCESS_KEY: 'x',
  CODEX_HOME: '/p/.codex', CLAUDE_CONFIG_DIR: '/p/.claude', SSH_AUTH_SOCK: '/run/ssh', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
  XDG_RUNTIME_DIR: '/run/user/1', NODE_OPTIONS: '--inspect', OVERDECK_DASHBOARD_SESSION_TOKEN: 'x', OVERDECK_RESUME: '1',
  OVERDECK_MODE: 'desktop', OVERDECK_TERMINAL_BACKEND: 'tmux', SOMETHING_ELSE: 'x',
};
const TAKEN = {
  LANG: 'de_DE.UTF-8', LC_ALL: 'C', DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/xauth', TERM: 'xterm', SHELL: '/bin/zsh',
  USER: 'ada', LOGNAME: 'ada', HTTPS_PROXY: 'http://proxy', no_proxy: 'localhost', NODE_EXTRA_CA_CERTS: '/p/ca.pem', CI: '1', VITEST: 'true',
  ELECTRON_RUN_AS_NODE: '1', OVERDECK_FRONTEND_DIR: '/app/public',
};
const OWN = { HOME: '/p', PATH: '/p/bin:/usr/bin', OVERDECK_HOME: '/p/.overdeck', API_PORT: '3010', TMPDIR: '/p/tmp', XDG_CONFIG_HOME: '/p/.config' };
const WINDOWS = { SystemRoot: 'D:\\Windows', ComSpec: 'D:\\Windows\\System32\\cmd.exe', PATHEXT: '.EXE', USERNAME: 'ada' };

const input = {
  folder: '/p/.overdeck/trial', port: 23010, cliproxyPort: 28317, parentUrl: 'http://127.0.0.1:3010',
  parent: { ...SECRETS, ...TAKEN, ...OWN, ...WINDOWS },
};
const SET = {
  PATH: '/p/.overdeck/trial/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/p/.overdeck/trial/home',
  XDG_CONFIG_HOME: '/p/.overdeck/trial/cfg',
  XDG_DATA_HOME: '/p/.overdeck/trial/home/.local/share',
  XDG_STATE_HOME: '/p/.overdeck/trial/home/.local/state',
  XDG_CACHE_HOME: '/p/.overdeck/trial/home/.cache',
  TMPDIR: '/p/.overdeck/trial/tmp',
  TEMP: '/p/.overdeck/trial/tmp',
  TMP: '/p/.overdeck/trial/tmp',
  GH_CONFIG_DIR: '/p/.overdeck/trial/od/gh',
  GIT_CONFIG_NOSYSTEM: '1',
  OVERDECK_HOME: '/p/.overdeck/trial/od',
  OVERDECK_TRIAL: '/p/.overdeck/trial',
  OVERDECK_DISABLE_DEACON: '1',
  OVERDECK_TELEMETRY: '0',
  OVERDECK_NO_BROWSER: '1',
  API_PORT: '23010',
  HOST: '127.0.0.1',
  DASHBOARD_URL: 'http://127.0.0.1:23010',
  OVERDECK_TRIAL_CLIPROXY_PORT: '28317',
  OVERDECK_TRIAL_PARENT: 'http://127.0.0.1:3010',
};

describe('the environment of a trial', () => {
  it('holds exactly the list on Linux, whatever the parent has', () => {
    expect(trialEnvironment({ ...input, platform: 'linux' })).toEqual({ ...TAKEN, ...SET });
  });

  it('has only the folders of the system on PATH on macOS', () => {
    expect(trialEnvironment({ ...input, platform: 'darwin' })).toEqual({ ...TAKEN, ...SET, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
  });

  it('adds the variables of the system and the folders of a Windows home', () => {
    expect(trialEnvironment({ ...input, platform: 'win32' })).toEqual({
      ...TAKEN,
      ...WINDOWS,
      ...SET,
      PATH: 'D:\\Windows\\System32;D:\\Windows;D:\\Windows\\System32\\Wbem;D:\\Windows\\System32\\WindowsPowerShell\\v1.0',
      USERPROFILE: SET.HOME,
      APPDATA: `${SET.HOME}/AppData/Roaming`,
      LOCALAPPDATA: `${SET.HOME}/AppData/Local`,
    });
  });

  it('leaves out what the parent does not have', () => {
    expect(Object.keys(trialEnvironment({ ...input, parent: {}, platform: 'linux' })).sort()).toEqual(Object.keys(SET).sort());
  });
});

describe('the browser of a trial on Linux', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "trial's-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('gets the home and the PATH of the person back, and nothing of Overdeck', async () => {
    const bin = join(root, 'person');
    const seen = join(root, 'seen');
    mkdirSync(bin);
    writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\n{ echo "URL=$1"; env; } > '${seen.replace(/'/g, `'\\''`)}'\n`);
    chmodSync(join(bin, 'xdg-open'), 0o755);
    const folder = join(root, 'trial');
    const parent = { HOME: '/p', PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: '/run/user/1', OVERDECK_HOME: '/p/.overdeck', ELECTRON_RUN_AS_NODE: '1' };
    await writeTrialXdgOpen(folder, parent);

    execFileSync('xdg-open', ['https://example.com/?a=1&b=2'], { env: trialEnvironment({ ...input, folder, parent, platform: 'linux' }) });

    const lines = readFileSync(seen, 'utf8').split('\n');
    expect(lines).toContain('URL=https://example.com/?a=1&b=2');
    expect(lines).toContain('HOME=/p');
    expect(lines).toContain(`PATH=${parent.PATH}`);
    expect(lines).toContain('XDG_RUNTIME_DIR=/run/user/1');
    expect(lines.filter((line) => /^(OVERDECK_|XDG_CONFIG_HOME|TMPDIR|ELECTRON_RUN_AS_NODE)/.test(line))).toEqual([]);
  });
});
