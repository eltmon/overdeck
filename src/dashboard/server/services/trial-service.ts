/**
 * The trial of the first day, seen from the Overdeck that starts it (PAN-8467, D-11).
 *
 * One trial at a time. The mark in its folder says that it exists; whether it runs is known from the child process, so
 * a crash leaves nothing to repair but programs, and the next start ends those. The child has an IPC channel: it says
 * when it is ready and when the person ended it, and it ends by itself when the channel closes (`trial-self.ts`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import type { TrialState } from '@overdeck/contracts';

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { herdrSocketPath } from '../../../lib/terminal-backends/select.js';
import { trialEnvironment, writeTrialXdgOpen } from '../../../lib/trial/environment.js';
import {
  deleteTrialFolder,
  finishTrialDeletes,
  makeTrialFolder,
  makeTrialSubfolders,
  readTrialMark,
  trialFolderOf,
  whatWasMade,
  writeTrialMark,
} from '../../../lib/trial/folder.js';
import { isTrialProcess, trialLayout } from '../../../lib/trial/identity.js';
import { ASK_MS, endTrialProcesses } from '../../../lib/trial/processes.js';
import { dashboardRunsInContainer } from '../managed-traefik-identity.js';
import { TRIAL_END, TRIAL_READY } from './trial-self.js';

export const TRIAL_DID_NOT_START = 'The trial did not start. Nothing of yours was changed.';

/** The entry shows only where a whole trial was seen to work (D-13). */
const TRIAL_SYSTEMS: readonly NodeJS.Platform[] = ['linux'];

const READY_MS = 90_000;
/** The trial stops its conversations and then itself; both have a limit of 4 s (`trial-self.ts`, `shutdown-exit.ts`). */
const EXIT_MS = 10_000;
/** The path of a socket holds 104 bytes on macOS and 108 on Linux, with the zero at its end. */
const SOCKET_PATH_BYTES = 104;
const PORT_TRIES = 20;

/** The ports of the person's own Overdeck, of CLIProxy, and those that the tests of a workspace use. */
function isReservedPort(port: number): boolean {
  return port === 3010 || port === 3011 || port === 8317 || (port >= 7825 && port <= 7835);
}

function askForPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export async function pickTrialPort(taken: readonly number[] = [], ask: () => Promise<number> = askForPort): Promise<number> {
  for (let attempt = 0; attempt < PORT_TRIES; attempt += 1) {
    const port = await ask();
    if (port > 0 && !isReservedPort(port) && !taken.includes(port)) return port;
  }
  throw new Error('no free port');
}

export interface TrialServiceDeps {
  overdeckHome: string;
  /** The built server, and in a test a stand-in. */
  serverPath: string;
  available: boolean;
  readyMs?: number;
  exitMs?: number;
  askMs?: number;
  askForPort?: () => Promise<number>;
}

export interface TrialService {
  state(): Promise<TrialState>;
  /** For `index.html`, which waits for nothing: whether its page has to ask about a trial. */
  firstPaint(): Promise<'running' | 'ended' | null>;
  /** `parentUrl` is the page to go back to. Throws when the trial does not start. */
  start(parentUrl: string): Promise<TrialState>;
  end(): Promise<TrialState>;
  keep(): Promise<TrialState>;
  delete(): Promise<TrialState>;
  /** After a start of this Overdeck: ends the programs of a trial that outlived it, and finishes its deletes. */
  recover(): Promise<void>;
}

function whenExited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

/** Resolves true when `done` came first. The timer does not hold the process. */
async function within(ms: number, done: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref();
  });
  try {
    return await Promise.race([done.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTrialService(deps: TrialServiceDeps): TrialService {
  const { readyMs = READY_MS, exitMs = EXIT_MS, askMs = ASK_MS } = deps;
  const folder = trialFolderOf(deps.overdeckHome);
  let running: { child: ChildProcess; url: string } | null = null;
  let starting: Promise<TrialState> | null = null;

  // One change at a time, in the order in which they came. A change that fails does not stop the next one.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
    const next = last.then(change, change);
    last = next.catch(() => undefined);
    return next;
  };

  const endPrograms = async (): Promise<void> => {
    const left = await endTrialProcesses(folder, askMs);
    if (left.length > 0) console.warn(`[trial] could not end the processes ${left.join(', ')} of ${folder}`);
  };

  const stopChild = async (child: ChildProcess): Promise<void> => {
    if (child.connected) child.send(TRIAL_END, () => undefined);
    await within(exitMs, whenExited(child));
    await endPrograms();
  };

  const current = async (): Promise<TrialState> => {
    if (!deps.available) return { kind: 'unavailable' };
    if (running) return { kind: 'running', url: running.url };
    const mark = await readTrialMark(folder);
    if (mark === null) return { kind: 'none' };
    return { kind: mark.endedAt === null ? 'left' : 'ended', made: await whatWasMade(folder) };
  };

  const launch = async (parentUrl: string): Promise<void> => {
    const { overdeckHome, home, configHome } = trialLayout(folder);
    const socket = herdrSocketPath({ overdeckHome, configHome, homeDir: home });
    if (Buffer.byteLength(socket) >= SOCKET_PATH_BYTES) throw new Error(`the path ${socket} is too long for a socket`);
    const kept = await readTrialMark(folder);
    if (kept) await endPrograms();
    const mark = kept ?? await makeTrialFolder(folder);
    let child: ChildProcess | null = null;
    try {
      if (kept) await makeTrialSubfolders(folder);
      const port = await pickTrialPort([], deps.askForPort);
      const cliproxyPort = await pickTrialPort([port], deps.askForPort);
      if (process.platform === 'linux') await writeTrialXdgOpen(folder);
      const log = await open(join(folder, 'trial.log'), 'a', 0o600);
      try {
        // Windows cannot read the environment of a process, so there the command line names the folder.
        const named = process.platform === 'win32' ? [folder] : [];
        child = spawn(process.execPath, [deps.serverPath, ...named], {
          cwd: home,
          env: trialEnvironment({ folder, port, cliproxyPort, parentUrl }),
          stdio: ['ignore', log.fd, log.fd, 'ipc'],
          // Ctrl+C in the terminal of this Overdeck must not reach it: it ends when the channel closes, with everything of it.
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
        child.on('error', (error) => console.warn(`[trial] ${error.message}`));
      } finally {
        await log.close();
      }
      const started = child;
      const ready = new Promise<void>((resolve) => started.on('message', (message) => { if (message === TRIAL_READY) resolve(); }));
      const ended = whenExited(started);
      const inTime = await within(readyMs, Promise.race([ready, ended]));
      if (!inTime || !started.connected) throw new Error(inTime ? 'its server ended' : `it was not ready after ${readyMs} ms`);
      await writeTrialMark(folder, { ...mark, pid: started.pid ?? null, port, endedAt: null });
      running = { child: started, url: `http://127.0.0.1:${port}` };
      started.on('message', (message) => { if (message === TRIAL_END) void end().catch(warn); });
      void ended.then(() => inTurn(async () => {
        if (running?.child !== started) return;
        running = null; // It ended by itself, so it is offered again like after a crash.
        await endPrograms();
      })).catch(warn);
    } catch (error) {
      if (child) await stopChild(child);
      if (!kept) await deleteTrialFolder(folder);
      throw error;
    }
  };

  const warn = (error: unknown): void => console.warn(`[trial] ${error instanceof Error ? error.message : String(error)}`);

  const end = (): Promise<TrialState> => inTurn(async () => {
    if (running) {
      const { child } = running;
      const mark = await readTrialMark(folder);
      await stopChild(child);
      running = null;
      if (mark) await writeTrialMark(folder, { ...mark, pid: null, port: null, endedAt: new Date().toISOString() });
    }
    return current();
  });

  return {
    async state() {
      if (starting) return { kind: 'starting' };
      await last;
      return current();
    },
    async firstPaint() {
      if (!deps.available) return null;
      if (starting || running) return 'running';
      return (await readTrialMark(folder))?.endedAt ? 'ended' : null;
    },
    start(parentUrl) {
      starting ??= inTurn(async () => {
        if (deps.available && !running) {
          await launch(parentUrl).catch((error: unknown) => {
            warn(error);
            throw new Error(TRIAL_DID_NOT_START);
          });
        }
        return current();
      }).finally(() => { starting = null; });
      return starting;
    },
    end,
    keep: () => inTurn(async () => {
      const mark = running ? null : await readTrialMark(folder);
      if (mark?.endedAt) await writeTrialMark(folder, { ...mark, endedAt: null });
      return current();
    }),
    delete: () => inTurn(async () => {
      if (await readTrialMark(folder) !== null) await deleteTrialFolder(folder);
      return current();
    }),
    recover: () => inTurn(async () => {
      if (!deps.available) return;
      if (await readTrialMark(folder) !== null) await endPrograms();
      await finishTrialDeletes(deps.overdeckHome);
    }),
  };
}

/** A peer serves the home of somebody else, and the trial itself opens none. Browser tests let a peer do it. */
function opensTrials(): boolean {
  return TRIAL_SYSTEMS.includes(process.platform)
    && !dashboardRunsInContainer()
    && !isTrialProcess()
    && (!isPeerDashboardProcess() || process.env.OVERDECK_TRIAL_IN_PEER === '1');
}

let shared: TrialService | null = null;

export function trialService(): TrialService {
  shared ??= createTrialService({ overdeckHome: getOverdeckHome(), serverPath: process.argv[1] ?? '', available: opensTrials() });
  return shared;
}

/** What `<html data-trial>` says: `inside` in the trial itself. */
export async function trialFirstPaint(): Promise<'inside' | 'running' | 'ended' | null> {
  return isTrialProcess() ? 'inside' : trialService().firstPaint();
}
