// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PortScanner.ts @ aca353f2bb4
/**
 * Stop a dev server (PAN-6047 WI-4, D-16).
 *
 * Signals the process group of the pid that holds the port: shells with job control and agent
 * tool shells give every job its own group, so the group is the job. The stop is refused
 * `shared-group` when that group also holds
 *  - the dashboard server, one of its ancestors or one of its direct children;
 *  - a harness CLI (`claude`, `codex`, `pi`, `opencode`, `kimi`, `grok`, `gemini`,
 *    `cursor-agent`) whose environment has `OVERDECK_AGENT_ID` or `OVERDECK_CONVERSATION`
 *    (a harness running as a plain `node` process is not detected by this rule);
 *  - a process whose parent is a terminal-backend server (`herdr`, `tmux`): a pane's shell.
 * Just before signalling, the pid must still listen on the port (`not-found` otherwise).
 * SIGTERM goes to `-pgid`; while one of the group's original members remains after
 * {@link STOP_GRACE_MS}, SIGKILL follows. Windows runs `taskkill /PID <pid> /T`, then `/F`
 * after {@link STOP_GRACE_MS} when the port is still held.
 *
 * Every process read and signal is injectable; waits use `setTimeout`, so tests use fake timers.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';

import type { BrowserStopDevServerError } from '@overdeck/contracts';

import { parseEnviron } from './attribution.js';
import { collectListeners } from './listeners.js';

export const STOP_GRACE_MS = 3_000;
export const STOP_POLL_INTERVAL = 250;
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const HARNESS_COMMANDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'pi',
  'opencode',
  'kimi',
  'grok',
  'gemini',
  'cursor-agent',
]);
export const TERMINAL_BACKEND_COMMANDS: ReadonlySet<string> = new Set(['herdr', 'tmux']);
const AGENT_ENV_NAMES = ['OVERDECK_AGENT_ID', 'OVERDECK_CONVERSATION'] as const;

export const STOP_REFUSAL_MESSAGES: Record<BrowserStopDevServerError, string> = {
  'not-found': 'That process no longer listens on the port.',
  'shared-group':
    'This server shares its process group with Overdeck, an agent or a terminal pane, so stopping it would stop them too. Stop it from its terminal.',
  unsupported: 'Stopping dev servers is not available on this machine.',
  'signal-failed': 'The server could not be signalled.',
};

export class DevServerStopError extends Error {
  constructor(
    readonly reason: BrowserStopDevServerError,
    message: string = STOP_REFUSAL_MESSAGES[reason],
  ) {
    super(message);
    this.name = 'DevServerStopError';
  }
}

export interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** The command's base name. */
  readonly comm: string;
}

/** Parses `ps -A -o pid=,ppid=,pgid=,comm=`. */
export function parseProcessTable(raw: string): ReadonlyMap<number, ProcessTableRow> {
  const rows = new Map<number, ProcessTableRow>();
  for (const line of raw.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [pid, ppid, pgid] = [Number(match[1]), Number(match[2]), Number(match[3])];
    rows.set(pid, { pid, ppid, pgid, comm: basename(match[4]!.trim()) });
  }
  return rows;
}

export interface StopGroupFacts {
  readonly serverPid: number;
  /** Environments of the group's harness-named members (others are never read). */
  readonly environ: ReadonlyMap<number, Record<string, string> | null>;
}

/** The members of `pid`'s group whose environment the refusal rule needs. */
export function harnessMembers(table: ReadonlyMap<number, ProcessTableRow>, pid: number): number[] {
  const group = table.get(pid)?.pgid;
  if (group === undefined) return [];
  return [...table.values()].filter((row) => row.pgid === group && HARNESS_COMMANDS.has(row.comm)).map((row) => row.pid);
}

/** The process group stopping `pid` signals, or null when that group is shared (D-16). */
export function stoppableProcessGroup(
  table: ReadonlyMap<number, ProcessTableRow>,
  pid: number,
  facts: StopGroupFacts,
): number | null {
  const group = table.get(pid)?.pgid;
  if (group === undefined || group <= 1) return null;
  const { serverPid } = facts;
  const guarded = new Set([serverPid]);
  for (
    let parent = table.get(serverPid)?.ppid;
    parent !== undefined && parent > 1 && !guarded.has(parent);
    parent = table.get(parent)?.ppid
  ) {
    guarded.add(parent);
  }
  for (const row of table.values()) {
    if (row.pgid !== group) continue;
    if (guarded.has(row.pid) || row.ppid === serverPid) return null;
    const parent = table.get(row.ppid);
    if (parent !== undefined && TERMINAL_BACKEND_COMMANDS.has(parent.comm)) return null;
    if (HARNESS_COMMANDS.has(row.comm)) {
      const env = facts.environ.get(row.pid);
      if (env !== null && env !== undefined && AGENT_ENV_NAMES.some((name) => (env[name] ?? '').trim() !== '')) return null;
    }
  }
  return group;
}

export interface StopServerDeps {
  readonly platform?: NodeJS.Platform;
  readonly serverPid?: number;
  /** Whether `pid` holds a listener on `port` right now. */
  readonly stillListening?: (pid: number, port: number) => Promise<boolean>;
  /** Whether anything holds `port` right now (Windows). */
  readonly portHeld?: (port: number) => Promise<boolean>;
  /** Throws when the table cannot be read, so an empty table never reads as "everything exited". */
  readonly readProcessTable?: () => Promise<ReadonlyMap<number, ProcessTableRow>>;
  readonly readEnviron?: (pid: number) => Promise<Record<string, string> | null>;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly execFile?: (command: string, args: ReadonlyArray<string>) => Promise<void>;
}

const execFileAsync = promisify(execFileCallback);

const defaultReadProcessTable = async (): Promise<ReadonlyMap<number, ProcessTableRow>> => {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,comm='], {
    timeout: PS_TIMEOUT_MS,
    maxBuffer: PS_MAX_OUTPUT_BYTES,
    encoding: 'utf8',
  });
  return parseProcessTable(stdout);
};

/** Linux reads `/proc/<pid>/environ`; macOS parses `ps -E`, which appends the environment to argv. */
const defaultReadEnviron = (platform: NodeJS.Platform) => async (pid: number): Promise<Record<string, string> | null> => {
  if (platform === 'linux') {
    const content = await readFile(`/proc/${pid}/environ`, 'utf-8').catch(() => null);
    return content === null ? null : parseEnviron(content);
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_OUTPUT_BYTES,
      encoding: 'utf8',
    });
    const env: Record<string, string> = {};
    for (const entry of stdout.split(/\s+/)) {
      const name = AGENT_ENV_NAMES.find((candidate) => entry.startsWith(`${candidate}=`));
      if (name !== undefined && env[name] === undefined) env[name] = entry.slice(name.length + 1);
    }
    return env;
  } catch {
    return null;
  }
};

const defaultStillListening = async (pid: number, port: number): Promise<boolean> => {
  const scan = await collectListeners();
  return scan.supported && scan.sockets.some((socket) => socket.pid === pid && socket.port === port);
};

const defaultPortHeld = async (port: number): Promise<boolean> => {
  const scan = await collectListeners();
  return scan.supported && scan.sockets.some((socket) => socket.port === port);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isNoSuchProcess = (cause: unknown): boolean =>
  typeof cause === 'object' && cause !== null && 'code' in cause && (cause as { code: unknown }).code === 'ESRCH';

/** Stops the dev server `pid` that listens on `port`, or throws a {@link DevServerStopError}. */
export async function stopDevServer(input: { readonly pid: number; readonly port: number }, deps: StopServerDeps = {}): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const serverPid = deps.serverPid ?? process.pid;
  const stillListening = deps.stillListening ?? defaultStillListening;
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') throw new DevServerStopError('unsupported');
  if (input.pid === serverPid) throw new DevServerStopError('shared-group');
  if (!(await stillListening(input.pid, input.port))) throw new DevServerStopError('not-found');
  if (platform === 'win32') return stopWindowsServer(input, deps);

  const readProcessTable = deps.readProcessTable ?? defaultReadProcessTable;
  const readEnviron = deps.readEnviron ?? defaultReadEnviron(platform);
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  let table: ReadonlyMap<number, ProcessTableRow>;
  try {
    table = await readProcessTable();
  } catch (cause) {
    throw new DevServerStopError('signal-failed', `Reading the process table failed: ${String(cause)}`);
  }
  // It exited after the listener check, so there is nothing left to stop.
  if (!table.has(input.pid)) return;
  const environ = new Map(
    await Promise.all(harnessMembers(table, input.pid).map(async (pid) => [pid, await readEnviron(pid)] as const)),
  );
  const group = stoppableProcessGroup(table, input.pid, { serverPid, environ });
  if (group === null) throw new DevServerStopError('shared-group');

  // False when the whole group already exited.
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      kill(-group, signal);
      return true;
    } catch (cause) {
      if (isNoSuchProcess(cause)) return false;
      throw new DevServerStopError('signal-failed', `${signal} failed: ${String(cause)}`);
    }
  };
  if (!signalGroup('SIGTERM')) return;
  // While one of the group's original members is still in it, the group has not been reused,
  // so SIGKILL goes only to the job that ignored SIGTERM.
  const members = [...table.values()].filter((row) => row.pgid === group).map((row) => row.pid);
  const jobRunning = async (): Promise<boolean> => {
    try {
      const current = await readProcessTable();
      return members.some((pid) => current.get(pid)?.pgid === group);
    } catch {
      return false;
    }
  };
  for (let waited = 0; waited < STOP_GRACE_MS; waited += STOP_POLL_INTERVAL) {
    await sleep(STOP_POLL_INTERVAL);
    if (!(await jobRunning())) return;
  }
  signalGroup('SIGKILL');
}

async function stopWindowsServer(input: { readonly pid: number; readonly port: number }, deps: StopServerDeps): Promise<void> {
  const run =
    deps.execFile ??
    (async (command: string, args: ReadonlyArray<string>) => {
      await execFileAsync(command, [...args], { timeout: PS_TIMEOUT_MS, windowsHide: true });
    });
  const portHeld = deps.portHeld ?? defaultPortHeld;
  try {
    await run('taskkill', ['/PID', String(input.pid), '/T']);
  } catch (cause) {
    throw new DevServerStopError('signal-failed', `taskkill failed: ${String(cause)}`);
  }
  await sleep(STOP_GRACE_MS);
  if (!(await portHeld(input.port))) return;
  try {
    await run('taskkill', ['/PID', String(input.pid), '/T', '/F']);
  } catch (cause) {
    throw new DevServerStopError('signal-failed', `taskkill /F failed: ${String(cause)}`);
  }
}
