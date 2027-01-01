import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installWithRetry, NETWORK_ERROR, runCommand } from '../../../scripts/ci/install-deps.mjs';

const scriptPath = join(process.cwd(), 'scripts', 'ci', 'install-deps.mjs');

/** PAN-7650: what npm printed in `npx-replace-linux` when api.nuget.org did not answer. */
const INCIDENT = [
  'npm error code 1', 'npm error path /tmp/install-package-x/node_modules/onnxruntime-node', 'npm error command failed',
  'npm error command sh -c node ./script/install', 'npm error Error: connect ETIMEDOUT 150.171.109.117:443', "npm error   code: 'ETIMEDOUT',",
].join('\n');

type Scenario = { code: number; stdout?: string; stderr?: string };

/** A log collector whose `nextLog()` resolves on the next call, queued if one is already pending. */
function createLogWaiter() {
  const pending: string[] = [];
  const waiters: Array<(message: string) => void> = [];
  const calls: string[] = [];
  const log = (message: string) => {
    calls.push(message);
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else pending.push(message);
  };
  const nextLog = () => new Promise<string>((resolve) => {
    const queued = pending.shift();
    if (queued !== undefined) resolve(queued);
    else waiters.push(resolve);
  });
  return { log, nextLog, calls };
}

describe('install-deps.mjs (PAN-7089)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'overdeck-install-deps-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Writes a fake installer that plays back `scenarios` in order (repeating the last one), counting its own calls in a sibling file. */
  function writeFakeInstaller(scenarios: Scenario[]): { command: string[]; countFile: string } {
    const fakePath = join(dir, 'fake-installer.mjs');
    const countFile = join(dir, 'count.txt');
    writeFileSync(
      fakePath,
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const countFile = ${JSON.stringify(countFile)};
const scenarios = ${JSON.stringify(scenarios)};
const count = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
writeFileSync(countFile, String(count + 1));
const scenario = scenarios[Math.min(count, scenarios.length - 1)];
if (scenario.stdout) process.stdout.write(scenario.stdout);
if (scenario.stderr) process.stderr.write(scenario.stderr);
process.exitCode = scenario.code;
`,
    );
    return { command: [process.execPath, fakePath], countFile };
  }

  function callCount(countFile: string): number {
    return Number(readFileSync(countFile, 'utf8'));
  }

  describe('retries (fake timers)', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('retries once on a recovering 403 and returns 0', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 127, stderr: 'error: failed to download x@1.0.0: 403 Forbidden\n' },
        { code: 0, stdout: '1 package installed\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log, nextLog, calls } = createLogWaiter();

      const done = installWithRetry(command, { run, log });
      await nextLog();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);

      expect(await done).toBe(0);
      expect(callCount(countFile)).toBe(2);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('::warning title=Install retried');
      expect(calls[0]).toContain('403 Forbidden');
    });

    it('fails on all 3 attempts with waits of 10s then 30s, returning the installer code', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 127, stderr: 'error: failed to download x@1.0.0: 403 Forbidden\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log, nextLog, calls } = createLogWaiter();

      const done = installWithRetry(command, { run, log });
      await nextLog();
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);
      await nextLog();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(run).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(3);

      expect(await done).toBe(127);
      expect(callCount(countFile)).toBe(3);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toContain('::error title=Install failed');
      expect(calls[2]).toContain('403 Forbidden');
    });

    it('fails fast on a frozen lockfile with no wait', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 1, stderr: 'error: lockfile had changes, but lockfile is frozen\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log, calls } = createLogWaiter();

      expect(await installWithRetry(command, { run, log })).toBe(1);
      expect(callCount(countFile)).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('::error title=Install failed');
      expect(calls[0]).not.toContain('::warning');
    });

    it('fails fast on an integrity error that appears next to a 403', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 127, stderr: 'error: failed to download x@1.0.0: 403 Forbidden\nerror: Integrity check failed for tarball: x\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log } = createLogWaiter();

      expect(await installWithRetry(command, { run, log })).toBe(127);
      expect(callCount(countFile)).toBe(1);
    });

    it('fails fast on a coloured frozen-lockfile error', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 1, stderr: '\u001b[31merror\u001b[0m: lockfile had changes, but lockfile is frozen\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log } = createLogWaiter();

      expect(await installWithRetry(command, { run, log })).toBe(1);
      expect(callCount(countFile)).toBe(1);
    });

    it.each(['EUSAGE', 'EINTEGRITY'])('fails fast on npm code %s', async (code) => {
      const { command, countFile } = writeFakeInstaller([
        { code: 1, stderr: `npm error code ${code}\nnpm error some detail\n` },
      ]);
      const run = vi.fn(runCommand);
      const { log } = createLogWaiter();

      expect(await installWithRetry(command, { run, log })).toBe(1);
      expect(callCount(countFile)).toBe(1);
    });

    it('retries a skipped optional download once and returns 0 once it installs', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 0, stdout: 'warn: GET https://registry.npmjs.org/x/-/x-1.0.0.tgz - 403\n' },
        { code: 0, stdout: '1 package installed\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log, nextLog, calls } = createLogWaiter();

      const done = installWithRetry(command, { run, log });
      await nextLog();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await done).toBe(0);
      expect(callCount(countFile)).toBe(2);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('::warning title=Install retried');
    });

    it('fails with exit 1 when every attempt skips the same optional download', async () => {
      const { command, countFile } = writeFakeInstaller([
        { code: 0, stdout: 'warn: GET https://registry.npmjs.org/x/-/x-1.0.0.tgz - 403\n' },
      ]);
      const run = vi.fn(runCommand);
      const { log, nextLog, calls } = createLogWaiter();

      const done = installWithRetry(command, { run, log });
      await nextLog();
      await vi.advanceTimersByTimeAsync(10_000);
      await nextLog();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await done).toBe(1);
      expect(callCount(countFile)).toBe(3);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toContain('::error title=Install failed');
      expect(calls[2]).toContain('warn: GET');
    });

    it('returns 1 with no wait when the installer cannot start', async () => {
      const command = [join(dir, 'nonexistent-bun')];
      const run = vi.fn(runCommand);
      const { log, calls } = createLogWaiter();

      expect(await installWithRetry(command, { run, log })).toBe(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('could not start');
    });
  });

  describe('the cause of a failed install (PAN-7556)', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    const faults = async (output: string, result: { code?: number; startError?: string } = {}) => {
      const fault = vi.fn();
      const done = installWithRetry(['bun'], { run: async () => ({ code: 1, output, ...result }), log: () => {}, fault });
      await vi.runAllTimersAsync();
      expect(await done).not.toBe(0);
      return fault.mock.calls.length;
    };

    it.each([
      ['a frozen lockfile', 'error: lockfile had changes, but lockfile is frozen\n'],
      ['an integrity error next to a 403', 'error: x@1.0.0: 403 Forbidden\nerror: Integrity check failed for tarball: x\n'],
      ['a 404', 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x\n'],
      ['a failed script', 'error: postinstall script from "x" exited with 1\n'],
    ])('is not the network for %s', async (_label, output) => { expect(await faults(output)).toBe(1); });

    it('is not the network when the installer cannot start, or an optional package is a 404', async () => {
      expect(await faults('', { startError: 'spawn bun ENOENT' })).toBe(1);
      expect(await faults('warn: GET https://registry.npmjs.org/x/-/x-1.0.0.tgz - 404\n', { code: 0 })).toBe(1);
    });

    it.each([
      'error: failed to download x@1.0.0: 403 Forbidden', 'warn: GET https://registry.npmjs.org/x/-/x-1.0.0.tgz - 503', 'npm error code E429',
      'npm error 502 Bad Gateway - GET https://registry.npmjs.org/x', 'npm error code ECONNRESET', 'npm error network request failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org',
      INCIDENT,
      'error: ConnectionRefused downloading package manifest x', 'npm error network socket hang up',
    ])('is the network for: %s', async (output) => {
      expect(output).toMatch(NETWORK_ERROR);
      expect(await faults(`${output}\n`)).toBe(0);
    });

    it.each(['512 packages installed [2.1s]', 'error: x@4.5.03 failed', 'npm error 404 Not Found'])('does not read a network error into: %s', (output) => {
      expect(output).not.toMatch(NETWORK_ERROR);
    });
  });

  describe('CLI', () => {
    it('writes SETUP_FAULT=install to $GITHUB_ENV, and nothing without the variable', () => {
      const env = { ...process.env, PATH: dir, GITHUB_ENV: join(dir, 'github-env') };
      expect(spawnSync(process.execPath, [scriptPath, 'bun'], { env }).status).toBe(1);
      expect(readFileSync(env.GITHUB_ENV, 'utf8')).toBe('SETUP_FAULT=install\n');
      expect(spawnSync(process.execPath, [scriptPath, 'bun'], { env: { ...env, GITHUB_ENV: undefined } }).status).toBe(1);
    });

    function writeFakeBin(name: string, recordFile: string): string {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const binPath = join(binDir, name);
      writeFileSync(binPath, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(recordFile)}, process.argv.slice(2).join(' '));\n`);
      chmodSync(binPath, 0o755);
      return binDir;
    }

    it('bun mode spawns bun install --frozen-lockfile', () => {
      const recordFile = join(dir, 'record.txt');
      const binDir = writeFakeBin('bun', recordFile);

      const result = spawnSync(process.execPath, [scriptPath, 'bun'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}` },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(recordFile, 'utf8')).toBe('install --frozen-lockfile');
    });

    it('npm mode spawns npm ci', () => {
      const recordFile = join(dir, 'record.txt');
      const binDir = writeFakeBin('npm', recordFile);

      const result = spawnSync(process.execPath, [scriptPath, 'npm'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}` },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(recordFile, 'utf8')).toBe('ci');
    });

    it('package mode installs the file into a folder of its own and removes that folder', () => {
      const recordFile = join(dir, 'record.txt');
      const binDir = writeFakeBin('npm', recordFile);

      const result = spawnSync(process.execPath, [scriptPath, 'package', 'core.tgz'], {
        encoding: 'utf8', cwd: dir,
        env: { ...process.env, TMPDIR: dir, PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}` },
      });

      expect(result.status, result.stderr).toBe(0);
      const [, prefix] = /^install --prefix (\S+) --no-audit --no-fund \S+\/core\.tgz$/.exec(readFileSync(recordFile, 'utf8'))!;
      expect(prefix).toContain('install-package-');
      expect(existsSync(prefix!)).toBe(false);
    });

    it('package mode says that a failure was not the network', () => {
      const env = { ...process.env, PATH: dir, GITHUB_ENV: join(dir, 'github-env') };
      expect(spawnSync(process.execPath, [scriptPath, 'package', 'core.tgz'], { env }).status).toBe(1);
      expect(readFileSync(env.GITHUB_ENV, 'utf8')).toBe('SETUP_FAULT=install\n');
    });

    it.each([['yarn'], ['package']])('exits 2 with a usage line on stderr for: %s', (mode) => {
      const result = spawnSync(process.execPath, [scriptPath, mode], { encoding: 'utf8' });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('usage: node scripts/ci/install-deps.mjs <bun|npm>');
      expect(result.stderr).toContain('install-deps.mjs package <file.tgz>');
    });
  });
});
