/** PAN-7768: `stop()` of the isolated dashboard ends its tmux server, which is no child of it. */
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

import { managedInstanceName } from '../../../lib/instance-name.js';
import { startIsolatedDashboard } from './fixtures/isolated-dashboard';

test('the tmux server of an isolated dashboard outlives a restart on its home, and ends with it', async () => {
  test.setTimeout(120_000);
  const first = await startIsolatedDashboard();
  const isRunning = () => spawnSync('tmux', ['-L', managedInstanceName(first.home), 'show-options', '-g'], { stdio: 'ignore' }).status === 0;
  try {
    await expect.poll(isRunning, { timeout: 30_000 }).toBe(true);
  } finally {
    await first.stop({ keepHome: true });
  }
  expect(isRunning()).toBe(true);
  const second = await startIsolatedDashboard({ home: first.home });
  await second.stop();
  expect(isRunning()).toBe(false);
});
