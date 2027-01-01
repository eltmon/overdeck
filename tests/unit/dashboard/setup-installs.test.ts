/**
 * The shared setup installer (PAN-6557): one instance per server, and fresh checks after a job.
 * The runners are replaced, so no test installs anything.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  herdr: vi.fn<() => Promise<void>>(),
  refreshHostTools: vi.fn(),
  resetFirstRunCheckMemo: vi.fn(),
  invalidatePrerequisiteCatalog: vi.fn(),
}));

vi.mock('../../../src/lib/setup-installer.js', async (original) => {
  const unexpected = () => Promise.reject(new Error('this test starts only herdr'));
  return {
    ...(await original<typeof import('../../../src/lib/setup-installer.js')>()),
    defaultSetupInstallRunners: () => ({ herdr: mocks.herdr, tools: unexpected, tmux: unexpected, gh: unexpected, socat: unexpected, agy: unexpected }),
    // The real one looks for Herdr on this computer.
    setupInstallMissing: () => Promise.resolve(null),
  };
});
vi.mock('../../../src/lib/host-tools.js', async (original) => ({
  ...(await original<typeof import('../../../src/lib/host-tools.js')>()),
  refreshHostTools: mocks.refreshHostTools,
}));
vi.mock('../../../src/lib/first-run-checks.js', async (original) => ({
  ...(await original<typeof import('../../../src/lib/first-run-checks.js')>()),
  resetFirstRunCheckMemo: mocks.resetFirstRunCheckMemo,
}));
vi.mock('../../../src/dashboard/server/routes/misc/prerequisites-report.js', () => ({
  invalidatePrerequisiteCatalog: mocks.invalidatePrerequisiteCatalog,
}));

import { sharedSetupInstaller } from '../../../src/dashboard/server/services/setup-installs.js';

/** Lets the finished job run its continuations. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
const herdrState = () => sharedSetupInstaller().report().targets.herdr.job.state;

const cacheResets = [mocks.refreshHostTools, mocks.resetFirstRunCheckMemo, mocks.invalidatePrerequisiteCatalog];

beforeEach(() => {
  for (const mock of [mocks.herdr, ...cacheResets]) mock.mockReset();
});

describe('sharedSetupInstaller (PAN-6557)', () => {
  it('answers the same installer on every call', () => {
    expect(sharedSetupInstaller()).toBe(sharedSetupInstaller());
  });

  it('clears the three check caches once when a job settles, and not before', async () => {
    let finish = () => {};
    mocks.herdr.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    expect(sharedSetupInstaller().start('herdr', 'button').job.state).toBe('running');
    await flush();
    expect(mocks.herdr).toHaveBeenCalledTimes(1);
    for (const reset of cacheResets) expect(reset).not.toHaveBeenCalled();

    finish();
    await flush();
    expect(herdrState()).toBe('succeeded');
    for (const reset of cacheResets) expect(reset).toHaveBeenCalledTimes(1);
  });

  it('clears them after a failed job too: a failed install can leave part of the tool', async () => {
    mocks.herdr.mockRejectedValue(new Error('no network'));
    sharedSetupInstaller().start('herdr', 'button');
    await flush();
    expect(herdrState()).toBe('failed');
    for (const reset of cacheResets) expect(reset).toHaveBeenCalledTimes(1);
  });
});
