/** PAN-7810: with real folders and real Node processes. CI proves nothing here by its own build: its folder is always new. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** macOS has no /proc; `ps` is asked there. */
const system = vi.hoisted(() => ({ hasProc: true }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (path: string) => (path.startsWith('/proc/') ? system.hasProc && fs.existsSync(path) : fs.existsSync(path)) };
});

// @ts-expect-error a plain script without types
import { removeOldOutput } from '../../../scripts/old-server-output.mjs';

const STAYS = ['chunk-new.js', 'chunk-new.js.map', 'pty.mjs', 'server.js'];
let root: string;
let folder: string;
let said: string[];
let running: ChildProcess[];

function checkout(name: string): string {
  const dist = join(root, name, 'dist/dashboard');
  for (const sub of ['public', 'prompts']) mkdirSync(join(dist, sub), { recursive: true });
  // It says that it runs, and stays until its input ends.
  writeFileSync(join(dist, 'server.js'), "process.stdin.resume(); console.log('ready');");
  for (const file of [...STAYS.filter((file) => file !== 'server.js'), 'chunk-old.js', 'chunk-old.js.map', 'public/old.js', 'prompts/old.js']) writeFileSync(join(dist, file), '');
  return dist;
}
async function start(script: string, cwd: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [script], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  running.push(child);
  await once(child.stdout!, 'data');
  return child;
}
const build = (dist = folder) => removeOldOutput(dist, new Set(['server.js', 'chunk-new.js']), ['server.js'], (line: string) => said.push(line));
const files = () => readdirSync(folder).filter((name) => name.includes('.')).sort();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'old-output-'));
  folder = checkout('checkout');
  said = [];
  running = [];
  system.hasProc = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const child of running) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

describe('the server build and the files of older builds', () => {
  it('removes them, and nothing that another step made', () => {
    build();
    expect(files()).toEqual(STAYS);
    expect(readdirSync(join(folder, 'public'))).toEqual(['old.js']);
    expect(readdirSync(join(folder, 'prompts'))).toEqual(['old.js']);
    expect(said).toEqual([`Removed 2 files of older builds from ${folder}.`]);
    build();
    expect(said).toHaveLength(1);
  });

  it.each([
    ['an absolute path', () => join(folder, 'server.js'), () => root],
    ['a relative path', () => 'dist/dashboard/server.js', () => join(root, 'checkout')],
    ['a path from inside', () => 'server.js', () => folder],
    ['a link to the checkout', () => { symlinkSync(join(root, 'checkout'), join(root, 'link')); return join(root, 'link/dist/dashboard/server.js'); }, () => root],
  ])('leaves all of them while a dashboard runs that was started with %s, and removes them after its end', async (_how, script, cwd) => {
    const child = await start(script(), cwd());
    build();
    expect(files()).toEqual(['chunk-new.js', 'chunk-new.js.map', 'chunk-old.js', 'chunk-old.js.map', 'pty.mjs', 'server.js']);
    expect(said).toEqual([expect.stringContaining(`process ${child.pid} runs from it`)]);
    child.stdin!.end();
    await once(child, 'exit');
    build();
    expect(files()).toEqual(STAYS);
  });

  it('removes them when a dashboard of another folder has this checkout as its working directory', async () => {
    await start(join(checkout('generation'), 'server.js'), join(root, 'checkout'));
    build();
    expect(files()).toEqual(STAYS);
  });

  it('asks ps where there is no /proc, and leaves all when that does not tell the folder', () => {
    system.hasProc = false;
    vi.stubEnv('PATH', `${root}:${process.env['PATH']}`);
    const ps = (...lines: string[]) => writeFileSync(join(root, 'ps'), `#!/bin/sh\ncat <<'END'\n${lines.join('\n')}\nEND\n`, { mode: 0o755 });
    const elsewhere = `   11 /usr/bin/node ${checkout('generation')}/server.js`;
    ps(elsewhere, `   12 /usr/bin/node --flag ${folder}/server.js --port 1`);
    build();
    ps(elsewhere, '   13 node dist/dashboard/server.js');
    build();
    ps('   14 node /a folder/with spaces/dist/dashboard/server.js');
    build();
    expect(said.map((line) => line.match(/process (\d+) runs/)?.[1])).toEqual(['12', '13', '14']);
    ps(elsewhere, `   15 tail -f ${folder}/server.log`);
    build();
    expect(files()).toEqual(STAYS);
  });

  it('never fails the build', () => {
    build(join(root, 'none'));
    expect(said).toEqual([expect.stringContaining('Files of older builds stay in')]);
  });
});
