/**
 * Raises and keeps fs.inotify.max_user_watches, the file-watcher limit of this user (PAN-8471).
 *
 * The write needs root. In a browser on this computer, pkexec opens the password dialog of the desktop. Everywhere
 * else the answer is `terminal`, and the dashboard opens a window that runs the same script with sudo. The new limit
 * is the only variable part of that script. Every child process goes through injected deps, so tests never run one.
 */
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { resolveDesktopEnv, type ResolveDesktopEnvResult } from '../computer-use/desktop-env.js';
import { shellQuote } from '../shell-quote.js';
import { parseProcLimit } from './inotify.js';

const LIVE_LIMIT = '/proc/sys/fs/inotify/max_user_watches';
/** Sorts after `99-inotify.conf` and the like, so none of them wins at the next start. */
const LIMIT_FILE = '/etc/sysctl.d/99-zz-overdeck-inotify.conf';
const MIN_LIMIT = 2_097_152;
const DIALOG_TIMEOUT_MS = 5 * 60_000;

export type RaiseWatchLimitResult =
  | { status: 'done'; limit: number; persisted: boolean }
  | { status: 'cancelled' | 'failed'; message: string }
  | { status: 'terminal' };

export interface WatchLimitDeps {
  readLimit: () => Promise<number | null>;
  readPersistedLimit: () => Promise<number | null>;
  desktopEnv: () => Promise<ResolveDesktopEnvResult>;
  execFile: (file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<unknown>;
}

const defaultDeps: WatchLimitDeps = {
  readLimit: () => fsp.readFile(LIVE_LIMIT, 'utf-8').then(parseProcLimit, () => null),
  readPersistedLimit: () => readPersistedInotifyWatchLimit(),
  desktopEnv: () => resolveDesktopEnv(),
  execFile: promisify(execFile),
};

/** A computer that already has the usual limit gets twice as much; else the button would change nothing. */
const newLimit = (current: number | null): number => Math.max(MIN_LIMIT, 2 * (current ?? 0));

/** Writes only our own file and the live value: `sysctl --system` would apply every other file again. */
function raiseScript(limit: number): string {
  return `set -e; umask 022; echo 'fs.inotify.max_user_watches = ${limit}' > ${LIMIT_FILE}; echo ${limit} > ${LIVE_LIMIT}`;
}

/** What the terminal window runs. */
export async function watchLimitTerminalCommand(deps: Pick<WatchLimitDeps, 'readLimit'> = defaultDeps): Promise<string> {
  return `sudo /bin/sh -c ${shellQuote(raiseScript(newLimit(await deps.readLimit())))}`;
}

async function raiseWithDialog(deps: WatchLimitDeps): Promise<RaiseWatchLimitResult> {
  const desktop = await deps.desktopEnv();
  if (!desktop.ok) return { status: 'terminal' };
  const limit = newLimit(await deps.readLimit());
  try {
    await deps.execFile('pkexec', ['/bin/sh', '-c', raiseScript(limit)], { env: desktop.env, timeout: DIALOG_TIMEOUT_MS });
  } catch (error) {
    const { code, killed, stderr, message } = error as { code?: unknown; killed?: boolean; stderr?: unknown; message?: string };
    const output = String(stderr ?? '');
    if (code === 126) return { status: 'cancelled', message: 'You cancelled the password dialog. Nothing was changed.' };
    // Nobody answered the dialog, or this desktop has none.
    if (killed || code === 127 || code === 'ENOENT' || output.includes('No authentication agent found')) return { status: 'terminal' };
    const lastLine = output.split('\n').map((line) => line.trim()).filter(Boolean).at(-1);
    return { status: 'failed', message: lastLine ?? message ?? String(error) };
  }
  const live = await deps.readLimit();
  if (live === null || live < limit) {
    return { status: 'failed', message: `The limit did not change. It is ${live?.toLocaleString('en-US') ?? 'unreadable'}.` };
  }
  const persisted = await deps.readPersistedLimit();
  return { status: 'done', limit: live, persisted: persisted !== null && persisted >= limit };
}

let running: Promise<RaiseWatchLimitResult> | null = null;

/** `local`: the person sits at this computer, so they can see its password dialog. A second call joins the first. */
export async function raiseWatchLimit({ local, deps }: { local: boolean; deps?: Partial<WatchLimitDeps> }): Promise<RaiseWatchLimitResult> {
  if (!local) return { status: 'terminal' };
  running ??= raiseWithDialog({ ...defaultDeps, ...deps }).finally(() => { running = null; });
  return running;
}

/**
 * Resolves the persisted fs.inotify.max_user_watches the way systemd-sysctl
 * does: /usr/lib/sysctl.d < /run/sysctl.d < /etc/sysctl.d (same basename in a
 * higher-precedence dir masks the lower), files applied in sorted order with
 * the last match winning, and /etc/sysctl.conf applied last of all.
 */
export async function readPersistedInotifyWatchLimit(): Promise<number | null> {
  const dirsByPrecedence = ['/usr/lib/sysctl.d', '/run/sysctl.d', '/etc/sysctl.d'];
  const fileByBasename = new Map<string, string>();
  for (const dir of dirsByPrecedence) {
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith('.conf')) fileByBasename.set(entry, join(dir, entry));
    }
  }
  const files = [...fileByBasename.keys()].sort().map((name) => fileByBasename.get(name)!);
  files.push('/etc/sysctl.conf');

  let persisted: number | null = null;
  for (const file of files) {
    let content: string;
    try {
      content = await fsp.readFile(file, 'utf-8');
    } catch {
      continue;
    }
    for (const line of content.split('\n')) {
      const match = line.match(/^\s*fs\.inotify\.max_user_watches\s*=\s*(\d+)\s*$/);
      if (match) persisted = Number(match[1]);
    }
  }
  return persisted;
}
