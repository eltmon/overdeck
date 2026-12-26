/** PAN-7253: a helper that cannot start costs nothing but the direct starts, and never the server. */
import { EventEmitter } from 'node:events';
import type * as ChildProcessModule from 'node:child_process';
import type * as FsModule from 'node:fs';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), scriptExists: true }));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof ChildProcessModule>()), spawn: mocks.spawn }));
vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal<typeof FsModule>()), existsSync: () => mocks.scriptExists }));

import { execFileRead, spawnHelperPid, startSpawnHelper, stopSpawnHelper } from '../client.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  mocks.spawn.mockReset();
  mocks.scriptExists = true;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  stopSpawnHelper();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each<[string, () => unknown]>([
  ['spawn throws', () => { throw Object.assign(new Error('spawn ENOMEM'), { code: 'ENOMEM' }); }],
  ['the child has no pipes, as without a free file descriptor', () => {
    const child = Object.assign(new EventEmitter(), { stdin: undefined, stdout: undefined, pid: undefined });
    queueMicrotask(() => child.emit('error', new Error('spawn EMFILE')));
    return child;
  }],
])('tries again later when %s, and reads go on directly', async (_name, start) => {
  mocks.spawn.mockImplementation(start);
  startSpawnHelper();
  expect(spawnHelperPid()).toBeNull();
  expect((await execFileRead('echo', ['direct'])).stdout).toBe('direct\n');
  for (const [wait, tries] of [[999, 1], [1, 2], [1_999, 2], [1, 3], [4_000, 4]] as const) {
    await vi.advanceTimersByTimeAsync(wait);
    expect(mocks.spawn).toHaveBeenCalledTimes(tries);
  }
  stopSpawnHelper();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(4);
});

it('says once that a build lacks the script, and does not try to run it', async () => {
  mocks.scriptExists = false;
  startSpawnHelper();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledTimes(1);
  expect((await execFileRead('echo', ['direct'])).stdout).toBe('direct\n');
});
