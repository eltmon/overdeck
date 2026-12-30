import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pathsInUseUnder } from '../process-cwd.js';

let base: string;
let dir: string;
let elsewhere: string;
let children: ChildProcess[];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'process-cwd-')));
  dir = join(base, 'scratch');
  elsewhere = join(base, 'elsewhere');
  await mkdir(join(dir, 'work'), { recursive: true });
  await mkdir(elsewhere);
  children = [];
});

afterEach(async () => {
  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  })));
  await rm(base, { recursive: true, force: true });
});

/** Starts a real process that works in `cwd` and, when given, holds `file` open. Resolves when it does. */
async function startProcess(cwd: string, file?: string, program = process.execPath): Promise<void> {
  const script = `${file ? `require('fs').openSync(${JSON.stringify(file)}, 'r');` : ''}`
    + `process.stdout.write('ready'); setInterval(() => {}, 1000);`;
  const child = spawn(program, ['-e', script], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the process ended early: ${code}`)));
    child.stdout!.once('data', () => resolve());
  });
  children.push(child);
}

describe('pathsInUseUnder', () => {
  it('finds a process by its working directory and one by an open file only', async () => {
    const file = join(dir, 'open.txt');
    await writeFile(file, 'x');
    await startProcess(join(dir, 'work'));
    await startProcess(elsewhere, file);

    expect((await pathsInUseUnder(dir))?.sort()).toEqual([file, join(dir, 'work')]);
  });

  it('finds a process by its program file', async () => {
    const program = join(dir, 'program');
    await copyFile(process.execPath, program, constants.COPYFILE_FICLONE);
    await startProcess(elsewhere, undefined, program);

    expect(await pathsInUseUnder(dir)).toContain(program);
  });

  it('finds neither a process in a folder whose name only starts the same, nor a hard link of an open file', async () => {
    const sibling = `${dir}-2`;
    await mkdir(sibling);
    await writeFile(join(dir, 'package.node'), 'x');
    await link(join(dir, 'package.node'), join(elsewhere, 'package.node'));
    await startProcess(sibling);
    await startProcess(elsewhere, join(elsewhere, 'package.node'));

    expect(await pathsInUseUnder(dir)).toEqual([]);
  });

  it('gives null for a folder that does not exist', async () => {
    expect(await pathsInUseUnder(join(base, 'missing'))).toBeNull();
  });

  it('reads lsof on macOS, also when lsof could not read every process, and gives null without lsof', async () => {
    const listing = ['p10', 'fcwd', `n${dir}/work`, 'p11', 'f3', `n${dir}/open.txt`, 'f4', `n${dir}-2/other.txt`, 'f5', 'n*:3011', ''].join('\n');
    const run = vi.fn(async (_file: string, _args: string[]) => listing);

    expect(await pathsInUseUnder(dir, { platform: 'darwin', run })).toEqual([`${dir}/work`, `${dir}/open.txt`]);
    expect(run.mock.calls).toEqual([['lsof', ['-nP', '-Fn']]]);

    const exitsOne = async () => { throw Object.assign(new Error('exit 1'), { code: 1, stdout: listing }); };
    expect(await pathsInUseUnder(dir, { platform: 'darwin', run: exitsOne })).toEqual([`${dir}/work`, `${dir}/open.txt`]);

    const cutOff = async () => { throw Object.assign(new Error('timed out'), { code: null, killed: true, stdout: listing }); };
    expect(await pathsInUseUnder(dir, { platform: 'darwin', run: cutOff })).toBeNull();

    const missing = async () => { throw Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT', stdout: '' }); };
    expect(await pathsInUseUnder(dir, { platform: 'darwin', run: missing })).toBeNull();
  });
});
