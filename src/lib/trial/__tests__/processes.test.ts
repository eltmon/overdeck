/** PAN-8467 WI-3: which processes belong to a trial, and how they end. Real child processes. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { endTrialProcesses, parseMacProcesses, parseWindowsProcesses, trialProcesses } from '../processes.js';

let folder: string;
const started: ChildProcess[] = [];

async function run(script: string, env: Record<string, string>): Promise<ChildProcess> {
  const child = spawn('/bin/sh', ['-c', `${script}`], { env: { PATH: '/usr/bin:/bin', ...env }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(child);
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  return child;
}
const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'trial-processes-')); });
afterEach(() => {
  for (const child of started.splice(0)) if (isRunning(child)) process.kill(-child.pid!, 'SIGKILL');
  rmSync(folder, { recursive: true, force: true });
});

describe('the processes of a trial', () => {
  it('finds them by the folder in their environment, and no other', async () => {
    const own = await run('echo up; exec sleep 60', { OVERDECK_TRIAL: folder });
    await run('echo up; exec sleep 60', { OVERDECK_TRIAL: `${folder}-2` });
    await run('echo up; exec sleep 60', { OTHER: folder });
    await run(`echo up; exec sleep 60 # ${folder}`, {});
    expect(await trialProcesses(folder)).toEqual([own.pid]);
  });

  it('asks first, forces what stays, and leaves the others alone', async () => {
    const polite = await run('echo up; exec sleep 60', { OVERDECK_TRIAL: folder });
    const stubborn = await run('trap "" TERM; echo up; while :; do sleep 0.1; done', { OVERDECK_TRIAL: folder });
    const other = await run('echo up; exec sleep 60', {});
    expect(await endTrialProcesses(folder, 400)).toEqual([]);
    expect(await trialProcesses(folder)).toEqual([]);
    await Promise.all([polite, stubborn].map((child) => isRunning(child) && new Promise((resolve) => child.once('exit', resolve))));
    expect(polite.signalCode).toBe('SIGTERM');
    expect(stubborn.signalCode).toBe('SIGKILL');
    expect(isRunning(other)).toBe(true);
  });

  it('reads the variables that `ps` lists on macOS', () => {
    const output = [
      '  101 /opt/node server.js HOME=/h OVERDECK_TRIAL=/o/trial PATH=/bin',
      '  102 /opt/node server.js OVERDECK_TRIAL=/o/trial',
      '  103 /opt/node server.js OVERDECK_TRIAL=/o/trial-2 PATH=/bin',
      '  104 vim /o/trial/trial.json PATH=/bin',
    ].join('\n');
    expect(parseMacProcesses(output, '/o/trial')).toEqual([101, 102]);
  });

  it('reads the program and the command line on Windows', () => {
    const at = 'C:\\Users\\a\\.overdeck\\trial';
    const rows = [
      { ProcessId: 1, ExecutablePath: `${at}\\home\\herdr.exe`, CommandLine: 'herdr server' },
      { ProcessId: 2, ExecutablePath: 'C:\\node.exe', CommandLine: `"C:\\node.exe" server.js ${at.toUpperCase()}` },
      { ProcessId: 3, ExecutablePath: 'C:\\node.exe', CommandLine: `node ${at}-deleting-1\\x.js` },
      { ProcessId: 4, ExecutablePath: null, CommandLine: null },
    ];
    expect(parseWindowsProcesses(JSON.stringify(rows), at)).toEqual([1, 2]);
    expect(parseWindowsProcesses(JSON.stringify(rows[0]), at)).toEqual([1]);
    expect(parseWindowsProcesses('', at)).toEqual([]);
  });
});
