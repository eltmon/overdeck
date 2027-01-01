/**
 * Which processes belong to a trial of the first day, and how they end (PAN-8467, D-12).
 *
 * Herdr, tmux and what runs in them outlive the server on purpose, so the processes are found by a sign that every
 * one of them carries, and not by who started whom: the variable `OVERDECK_TRIAL` with this folder. On Windows,
 * where nobody can read the environment of another process, the sign is the folder in the program or the command line.
 * The browser of the person never carries it (`trialXdgOpen`).
 */
import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { TRIAL_VARIABLE } from './identity.js';

const execFileAsync = promisify(execFile);
const LISTING = { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, windowsHide: true } as const;

const POLL_MS = 100;
/** How long a program may take after it was asked to end. */
export const ASK_MS = 5_000;
/** How long a forced end may take until the system has removed the process. */
const FORCE_MS = 5_000;

async function linuxProcesses(folder: string): Promise<number[]> {
  const sign = Buffer.from(`\0${TRIAL_VARIABLE}=${folder}\0`);
  const uid = process.getuid?.();
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(pids.map(async (pid) => {
    try {
      if ((await stat(`/proc/${pid}`)).uid !== uid) return [];
      const environment = Buffer.concat([Buffer.from('\0'), await readFile(`/proc/${pid}/environ`), Buffer.from('\0')]);
      return environment.includes(sign) ? [Number(pid)] : [];
    } catch {
      return []; // It ended meanwhile, or it is not ours to read.
    }
  }));
  return found.flat();
}

/** The output of `ps -xEww -o pid=,command=`, which lists the variables after the command line. */
export function parseMacProcesses(output: string, folder: string): number[] {
  const sign = ` ${TRIAL_VARIABLE}=${folder} `;
  return output.split('\n').flatMap((line) => (`${line} `.includes(sign) ? [Number.parseInt(line, 10)] : []));
}

/** The output of `Win32_Process` as JSON: one object, or a list. */
export function parseWindowsProcesses(output: string, folder: string): number[] {
  type Row = { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null };
  const rows = [JSON.parse(output || '[]') as Row | Row[]].flat();
  const place = folder.toLowerCase();
  const inside = (text: string | null): boolean => {
    const rest = text?.toLowerCase().split(place).slice(1) ?? [];
    return rest.some((after) => !/^[\w.-]/.test(after));
  };
  return rows.flatMap((row) => (inside(row.ExecutablePath) || inside(row.CommandLine) ? [row.ProcessId] : []));
}

/** Every process of the trial in this folder, without the one that asks. */
export async function trialProcesses(folder: string): Promise<number[]> {
  const list = async (): Promise<number[]> => {
    if (process.platform === 'linux') return linuxProcesses(folder);
    if (process.platform === 'win32') {
      const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const question = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
      return parseWindowsProcesses((await execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command', question], LISTING)).stdout, folder);
    }
    return parseMacProcesses((await execFileAsync('ps', ['-xEww', '-o', 'pid=,command='], LISTING)).stdout, folder);
  };
  return (await list()).filter((pid) => pid !== process.pid);
}

function signal(pids: readonly number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // It ended by itself.
    }
  }
}

/**
 * Ends every process of the trial: asked first, forced after {@link ASK_MS}. Returns those that are still there.
 * It looks again before each step, because a program can start another one while it ends.
 */
export async function endTrialProcesses(folder: string, askMs: number = ASK_MS): Promise<number[]> {
  const asked = new Set<number>();
  const start = Date.now();
  for (;;) {
    const left = await trialProcesses(folder);
    if (left.length === 0) return [];
    const spent = Date.now() - start;
    if (spent >= askMs + FORCE_MS) return left;
    if (spent >= askMs) {
      signal(left, 'SIGKILL');
    } else {
      signal(left.filter((pid) => !asked.has(pid)), 'SIGTERM');
      for (const pid of left) asked.add(pid);
    }
    await sleep(POLL_MS);
  }
}
