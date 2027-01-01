/** PAN-7650: the npx replace smoke tries an install three times, with a pause before each new try. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { installSubject } from '../../../scripts/lib/npx-replace-install.mjs';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const failed = { code: 1, output: 'npm error code ETIMEDOUT\n' };

it('waits 10 s and then 30 s, and gives up after the third failure', async () => {
  const run = vi.fn(async () => failed);
  const log = vi.fn();
  const done = installSubject('/work/npx', '/work/core.tgz', { run, log });

  await vi.advanceTimersByTimeAsync(9_999);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(3);

  expect(await done).toBe(false);
  expect(run).toHaveBeenLastCalledWith(['npm', 'install', '--prefix', '/work/npx', '--no-audit', '--no-fund', '/work/core.tgz']);
  expect(log).toHaveBeenCalledTimes(3);
});

it('is true when the second try works', async () => {
  const run = vi.fn(async () => ({ code: 0, output: 'added 362 packages\n' })).mockResolvedValueOnce(failed);
  const done = installSubject('/work/npx', '/work/core.tgz', { run, log: () => undefined });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await done).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
});
