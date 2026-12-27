/** PAN-7253: the new build starts its own server, and what goes wrong there looks like a failed start here. Real processes. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StageError } from '../../../lib/platform-lifecycle.js';
import { findBuildLauncher, startWithBuildLauncher, type LaunchRequest } from '../build-launcher.js';

let build: string;
let serverPath: string;
const launcher = (code: string): string => {
  const file = join(build, 'dist', 'dashboard-launcher.js');
  writeFileSync(file, code);
  return file;
};
const request = (): LaunchRequest => ({
  serverPath, repoRoot: build,
  bootGates: { deacon: { enabled: true, source: 'default' }, resume: { enabled: false, source: 'flag' } },
});

beforeEach(() => {
  build = mkdtempSync(join(tmpdir(), 'pan-7253-build-'));
  mkdirSync(join(build, 'dist', 'dashboard'), { recursive: true });
  serverPath = join(build, 'dist', 'dashboard', 'server.js');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(build, { recursive: true, force: true });
});
/** What reaches the caller's stderr from here on. */
const callerStderr = (): (() => string) => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  return () => write.mock.calls.map(([chunk]) => String(chunk)).join('');
};

it('uses the launcher of a build only when it has one that runs', async () => {
  await expect(findBuildLauncher(serverPath)).resolves.toBeNull();
  launcher('throw new Error("a module is missing")');
  await expect(findBuildLauncher(serverPath)).resolves.toBeNull();
  const file = launcher('console.log("hello"); console.log(JSON.stringify({ ready: process.argv[2] === "--check" }))');
  await expect(findBuildLauncher(serverPath)).resolves.toBe(file);
});

it('hands the request over and gives back a handle for the unit or the process', async () => {
  const echo = `const r = JSON.parse(process.argv[2]); console.log("a line of the start");
    console.log(JSON.stringify({ unit: [r.serverPath === ${JSON.stringify(serverPath)}, r.repoRoot === ${JSON.stringify(build)}, r.bootGates.resume.enabled].join() }));`;
  expect((await startWithBuildLauncher(launcher(echo), request())).unit).toBe('true,true,false');

  const handle = await startWithBuildLauncher(launcher('console.log(JSON.stringify({ pid: 4321 }))'), request());
  await expect(handle.pid!()).resolves.toBe(4321);
});

it('passes on what the launcher writes to stderr after a start', async () => {
  const stderr = callerStderr();
  const handle = await startWithBuildLauncher(launcher('console.warn("WARNING: no systemd unit"); console.log(JSON.stringify({ pid: 4321 }))'), request());
  expect(stderr()).toBe('WARNING: no systemd unit\n');
  await expect(handle.pid!()).resolves.toBe(4321);
});

it('writes nothing for a launcher that writes nothing to stderr', async () => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await startWithBuildLauncher(launcher('console.log(JSON.stringify({ pid: 4321 }))'), request());
  expect(write).not.toHaveBeenCalled();
});

it('passes on what the launcher writes to stderr before it fails', async () => {
  const stderr = callerStderr();
  const code = 'console.warn("WARNING: no systemd unit"); console.log(JSON.stringify({ error: "no server" })); process.exitCode = 1';
  await expect(startWithBuildLauncher(launcher(code), request())).rejects.toBeInstanceOf(StageError);
  expect(stderr()).toBe('WARNING: no systemd unit\n');
});

it.each([
  ['its own reason', 'console.log(JSON.stringify({ error: "systemd-run did not answer within 30s" })); process.exitCode = 1', /systemd-run did not answer within 30s/],
  ['no answer', 'process.exitCode = 1', /did not start the server/],
  ['an answer nobody can read', 'console.log("done")', /unreadable answer/],
])('fails as a start in this process fails: %s', async (_name, code, reason) => {
  const failure = await startWithBuildLauncher(launcher(code), request()).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(StageError);
  expect((failure as StageError).failure).toMatchObject({ stage: 'dashboard', reason: expect.stringMatching(reason) });
});

it('the launcher this version ships answers the check, and says why it did not start a missing server', async () => {
  const entry = fileURLToPath(new URL('../../dashboard-launcher.ts', import.meta.url));
  const run = (argument: string) => promisify(execFile)(process.execPath, ['--import', 'tsx', entry, argument], { env: { ...process.env, OVERDECK_HOME: build } })
    .catch((error: { stdout: string }) => error).then(({ stdout }) => JSON.parse(stdout.trim().split('\n').at(-1)!) as unknown);
  const [ready, missing] = await Promise.all([run('--check'), run(JSON.stringify(request()))]);
  expect(ready).toEqual({ ready: true });
  expect(missing).toEqual({ error: expect.stringContaining('Dashboard bundle not found') });
});
