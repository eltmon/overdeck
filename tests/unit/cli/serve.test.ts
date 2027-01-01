import type { spawn as spawnType } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock factories are hoisted — define TEMP_ROOT via vi.hoisted so it's
// available before the factory runs (matches project-registration.test.ts).
const { TEMP_ROOT } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: t } = require('node:os') as typeof import('node:os');
  return { TEMP_ROOT: j(t(), `pan-serve-test-${process.pid}`) };
});

vi.mock('../../../src/lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/paths.js')>();
  return { ...actual, packageRoot: TEMP_ROOT };
});

import { serveCommand } from '../../../src/cli/commands/serve.js';
import { _resetInternalTokenCacheForTests } from '../../../src/lib/internal-token.js';
import { getOverdeckHome } from '../../../src/lib/paths.js';

function tokenFilePath(): string {
  return join(getOverdeckHome(), 'internal-token');
}

type SpawnCall = { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined; cwd: string | undefined };

const answered = async (): Promise<void> => {};

function fakeSpawn(): { spawn: typeof spawnType; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const fake = (command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; cwd?: string }) => {
    calls.push({ command, args, env: options.env, cwd: options.cwd });
    return new EventEmitter();
  };
  return { spawn: fake as unknown as typeof spawnType, calls };
}

beforeEach(() => {
  mkdirSync(join(TEMP_ROOT, 'dist', 'dashboard', 'public'), { recursive: true });
  writeFileSync(join(TEMP_ROOT, 'dist', 'dashboard', 'server.js'), '');
  writeFileSync(join(TEMP_ROOT, 'dist', 'dashboard', 'public', 'index.html'), '');

  _resetInternalTokenCacheForTests();
  rmSync(tokenFilePath(), { force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;

  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(TEMP_ROOT, { recursive: true, force: true });
  // serveCommand mints <OVERDECK_HOME>/internal-token; never leave it for the
  // next test file in this worker's shared home (PAN-4881).
  rmSync(tokenFilePath(), { force: true });
});

describe('serveCommand', () => {
  it('starts a server run from a dashboard copy in OVERDECK_HOME (PAN-7119)', async () => {
    const { spawn, calls } = fakeSpawn();

    const promise = serveCommand(
      { port: '39100', open: false },
      { spawn, ensurePanCommand: async () => {}, copyWorkingDirectory: () => '/home/u/.overdeck' },
    );
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(calls[0]?.cwd).toBe('/home/u/.overdeck');
  });

  it('keeps the inherited working directory when not run from a copy (PAN-7119)', async () => {
    const { spawn, calls } = fakeSpawn();

    const promise = serveCommand({ port: '39100', open: false }, { spawn, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(calls[0]?.cwd).toBeUndefined();
  });

  it('writes the token file and never puts the token in the child env when no env token is set', async () => {
    const { spawn, calls } = fakeSpawn();
    const openBrowser = vi.fn().mockResolvedValue(undefined);

    const promise = serveCommand({ port: '39100' }, { spawn, openBrowser, waitForDashboard: answered, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(calls).toHaveLength(1);
    expect(calls[0]?.env?.OVERDECK_INTERNAL_TOKEN).toBeUndefined();

    const fileToken = readFileSync(tokenFilePath(), 'utf8').trim();
    expect(fileToken).toMatch(/^[a-f0-9]{64}$/);
    expect(openBrowser).toHaveBeenCalledWith(`http://localhost:39100#overdeck_token=${fileToken}`);
  });

  it('uses the token file over a stale env token', async () => {
    mkdirSync(getOverdeckHome(), { recursive: true });
    writeFileSync(tokenFilePath(), 'file-token\n');
    process.env.OVERDECK_INTERNAL_TOKEN = 'stale-token';

    const { spawn } = fakeSpawn();
    const openBrowser = vi.fn().mockResolvedValue(undefined);

    const promise = serveCommand({ port: '39101' }, { spawn, openBrowser, waitForDashboard: answered, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(openBrowser).toHaveBeenCalledWith('http://localhost:39101#overdeck_token=file-token');
  });

  it('produces the same token across two runs', async () => {
    const { spawn: spawn1 } = fakeSpawn();
    const openBrowser1 = vi.fn().mockResolvedValue(undefined);
    const promise1 = serveCommand({ port: '39102' }, { spawn: spawn1, openBrowser: openBrowser1, waitForDashboard: answered, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await promise1;

    _resetInternalTokenCacheForTests();
    const { spawn: spawn2 } = fakeSpawn();
    const openBrowser2 = vi.fn().mockResolvedValue(undefined);
    const promise2 = serveCommand({ port: '39102' }, { spawn: spawn2, openBrowser: openBrowser2, waitForDashboard: answered, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await promise2;

    expect(openBrowser1).toHaveBeenCalledTimes(1);
    expect(openBrowser2).toHaveBeenCalledTimes(1);
    const firstUrl = openBrowser1.mock.calls[0]?.[0] as string;
    const secondUrl = openBrowser2.mock.calls[0]?.[0] as string;
    expect(firstUrl).toBe(secondUrl);
  });

  it('opens no browser until the dashboard answers, then prints the address and opens it once', async () => {
    const { spawn } = fakeSpawn();
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    let answer = (): void => {};
    const waitForDashboard = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const logSpy = vi.spyOn(console, 'log');
    const printedAddress = () => logSpy.mock.calls.some((call) => String(call[0]).includes('http://localhost:39103'));

    await serveCommand({ port: '39103' }, { spawn, openBrowser, waitForDashboard, ensurePanCommand: async () => {} });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(printedAddress()).toBe(false);

    answer();
    await vi.advanceTimersByTimeAsync(0);

    expect(waitForDashboard).toHaveBeenCalledWith(39103, expect.any(Function));
    expect(printedAddress()).toBe(true);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
  });

  it('opens the browser anyway when the dashboard has not answered after 60 s', async () => {
    const { spawn } = fakeSpawn();
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await import('../../../src/lib/platform-lifecycle.js');

    await serveCommand({ port: '39107' }, { spawn, openBrowser, ensurePanCommand: async () => {} });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(openBrowser).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it('opens no browser when the server process exits before it answers', async () => {
    const child = new EventEmitter();
    const spawn = (() => child) as unknown as typeof spawnType;
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await import('../../../src/lib/platform-lifecycle.js');

    await serveCommand({ port: '39108' }, { spawn, openBrowser, ensurePanCommand: async () => {} });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_000);
    child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(openBrowser).not.toHaveBeenCalled();
  });

  it('never opens the browser with --no-open and still spawns the server on the port', async () => {
    const { spawn, calls } = fakeSpawn();
    const openBrowser = vi.fn().mockResolvedValue(undefined);

    const waitForDashboard = vi.fn(answered);

    await serveCommand({ port: '39104', open: false }, { spawn, openBrowser, waitForDashboard, ensurePanCommand: async () => {} });
    await vi.runAllTimersAsync();

    expect(waitForDashboard).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.env?.PORT).toBe('39104');
    expect(calls[0]?.env?.MALLOC_MMAP_THRESHOLD_).toBe('131072'); // PAN-7253
  });

  it('calls ensurePanCommand once, after spawn, and still opens the browser', async () => {
    const order: string[] = [];
    const { spawn: fakeSpawnFn, calls } = fakeSpawn();
    const spawn: typeof fakeSpawnFn = (...args) => {
      order.push('spawn');
      return fakeSpawnFn(...args);
    };
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    const ensurePanCommand = vi.fn(async () => {
      order.push('ensurePanCommand');
    });

    const promise = serveCommand({ port: '39105' }, { spawn, openBrowser, waitForDashboard: answered, ensurePanCommand });
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(calls).toHaveLength(1);
    expect(ensurePanCommand).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['spawn', 'ensurePanCommand']);
    expect(openBrowser).toHaveBeenCalledTimes(1);
  });

  it('calls ensurePanCommand once and prints the URL with --no-open', async () => {
    const order: string[] = [];
    const { spawn: fakeSpawnFn, calls } = fakeSpawn();
    const spawn: typeof fakeSpawnFn = (...args) => {
      order.push('spawn');
      return fakeSpawnFn(...args);
    };
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    const ensurePanCommand = vi.fn(async () => {
      order.push('ensurePanCommand');
    });
    const logSpy = vi.spyOn(console, 'log');

    await serveCommand({ port: '39106', open: false }, { spawn, openBrowser, ensurePanCommand });

    expect(calls).toHaveLength(1);
    expect(ensurePanCommand).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['spawn', 'ensurePanCommand']);
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes('39106'))).toBe(true);
    logSpy.mockRestore();
  });
});
