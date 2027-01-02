/**
 * The environment of a trial (PAN-8467): a list of what goes in, and not a copy, so no key and no sign-in of
 * the person gets there. `identity.ts` has the folders.
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';

import { shellQuote } from '../shell-quote.js';
import { TRIAL_VARIABLE, trialLayout } from './identity.js';

const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

const TAKEN: readonly string[] = [
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_ADDRESS', 'LC_COLLATE', 'LC_CTYPE', 'LC_IDENTIFICATION', 'LC_MEASUREMENT',
  'LC_MESSAGES', 'LC_MONETARY', 'LC_NAME', 'LC_NUMERIC', 'LC_PAPER', 'LC_TELEPHONE', 'LC_TIME',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'TERM', 'SHELL', 'USER', 'LOGNAME',
  ...PROXY_VARIABLES, ...PROXY_VARIABLES.map((name) => name.toLowerCase()),
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO',
  'CI', 'VITEST',
  // How the desktop app starts its server.
  'ELECTRON_RUN_AS_NODE', 'OVERDECK_FRONTEND_DIR',
];

const TAKEN_ON_WINDOWS: readonly string[] = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'PUBLIC',
  'ProgramData', 'ALLUSERSPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
];

/** The folders of the system only: the person's own programs are in others. */
function systemPath(parent: NodeJS.ProcessEnv, platform: NodeJS.Platform, bin: string): string {
  if (platform === 'win32') {
    const root = parent.SystemRoot ?? 'C:\\Windows';
    const system32 = win32.join(root, 'System32');
    return [system32, root, win32.join(system32, 'Wbem'), win32.join(system32, 'WindowsPowerShell', 'v1.0')].join(';');
  }
  if (platform === 'darwin') return '/usr/bin:/bin:/usr/sbin:/sbin';
  return [bin, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(':');
}

export interface TrialEnvironmentInput {
  folder: string;
  port: number;
  cliproxyPort: number;
  /** The address of the page that started the trial. */
  parentUrl: string;
  /** The environment of the Overdeck that starts it. */
  parent?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function trialEnvironment(input: TrialEnvironmentInput): Record<string, string> {
  const { port, cliproxyPort, parentUrl, parent = process.env, platform = process.platform } = input;
  const { folder, overdeckHome, home, configHome, tmp, bin } = trialLayout(input.folder);
  const windows = platform === 'win32';
  const taken = [...TAKEN, ...(windows ? TAKEN_ON_WINDOWS : [])].flatMap((name) => {
    const value = parent[name];
    return value ? [[name, value] as const] : [];
  });
  return {
    ...Object.fromEntries(taken),
    PATH: systemPath(parent, platform, bin),
    HOME: home,
    ...(windows ? {
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
    } : {}),
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    GH_CONFIG_DIR: join(overdeckHome, 'gh'),
    GIT_CONFIG_NOSYSTEM: '1',
    OVERDECK_HOME: overdeckHome,
    [TRIAL_VARIABLE]: folder,
    OVERDECK_DISABLE_DEACON: '1',
    OVERDECK_TELEMETRY: '0',
    OVERDECK_NO_BROWSER: '1',
    API_PORT: String(port),
    HOST: '127.0.0.1',
    DASHBOARD_URL: `http://127.0.0.1:${port}`,
    OVERDECK_TRIAL_CLIPROXY_PORT: String(cliproxyPort),
    OVERDECK_TRIAL_PARENT: parentUrl,
  };
}

/** What a browser of the person needs and a trial does not get, or gets with another value. */
const GIVEN_BACK: readonly string[] = [
  'HOME', 'PATH', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'TEMP', 'TMP',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS',
  'DESKTOP_SESSION', 'BROWSER',
];

/**
 * The `xdg-open` that a trial finds first on Linux. It gives the browser the person's own home back, or it would
 * start with an empty profile. It removes `OVERDECK_*`, so the end of the trial does not take the browser
 * for a process of its own.
 */
export function trialXdgOpen(parent: NodeJS.ProcessEnv): string {
  const lines = GIVEN_BACK.map((name) => {
    const value = parent[name];
    return value ? `export ${name}=${shellQuote(value)}` : `unset ${name}`;
  });
  return `#!/bin/sh
# Written by Overdeck: open the page with the person's own home, not with the one of the trial.
for name in $(env | sed -n 's/^\\(OVERDECK_[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$name"; done
unset ELECTRON_RUN_AS_NODE
${lines.join('\n')}
exec xdg-open "$@"
`;
}

/** Writes it into the folder that `trialEnvironment` puts first on PATH. Only Linux needs it. */
export async function writeTrialXdgOpen(folder: string, parent: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { bin } = trialLayout(folder);
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(join(bin, 'xdg-open'), trialXdgOpen(parent), { mode: 0o700 });
  await chmod(join(bin, 'xdg-open'), 0o700);
}
