/**
 * PAN-7119 D-12: `pan update` from a dashboard copy installs into the install
 * the copy came from and names the updated CLI in its restart line, not the
 * copy's own.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  installOverdeckPackage: vi.fn(async () => undefined),
  readDashboardCopy: vi.fn(),
  updateRuntimeHome: vi.fn(),
  updatedPackageRoot: vi.fn(),
  autoSync: false,
  syncCommand: vi.fn(async () => undefined),
  spawn: vi.fn(),
}));

vi.mock('../../../src/lib/update-manager.js', () => ({
  installOverdeckPackage: mocks.installOverdeckPackage,
  UpdateManager: class {
    async check() { return { phase: 'available', targetVersion: '2.0.0' }; }
    getSnapshot() { return { phase: 'available', targetVersion: '2.0.0' }; }
  },
}));
vi.mock('../../../src/lib/deploy/dashboard-copy.js', () => ({
  readDashboardCopy: mocks.readDashboardCopy,
  updateRuntimeHome: mocks.updateRuntimeHome,
  updatedPackageRoot: mocks.updatedPackageRoot,
}));
vi.mock('../../../src/lib/config.js', () => ({ loadConfigSync: () => ({ sync: { auto_sync: mocks.autoSync } }) }));
vi.mock('../../../src/cli/commands/sync.js', () => ({ syncCommand: mocks.syncCommand }));
vi.mock('child_process', async (importActual) => ({ ...(await importActual<typeof import('child_process')>()), spawn: mocks.spawn }));
vi.mock('../../../src/cli/exit.js', () => ({ exitCli: vi.fn() }));

const { updateCommand } = await import('../../../src/cli/commands/update.js');

const printed = () => vi.mocked(console.log).mock.calls.map((args) => args.join(' ')).join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.autoSync = false;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pan update from a dashboard copy', () => {
  it('installs into the connect runtime and prints the updated CLI\'s restart command', async () => {
    mocks.readDashboardCopy.mockReturnValue({ dir: '/home/u/.overdeck/dashboard-copies/1.0.0-aaaaaaaaaaaa', record: { sourceKind: 'npx' } });
    mocks.updateRuntimeHome.mockReturnValue('/home/u/.overdeck');
    mocks.updatedPackageRoot.mockReturnValue('/home/u/.overdeck/runtime/node_modules/@overdeck/core');

    await updateCommand({});

    expect(mocks.installOverdeckPackage).toHaveBeenCalledWith('2.0.0', '/home/u/.overdeck');
    expect(printed()).toContain(
      `Restart the dashboard to run it: ${process.execPath} /home/u/.overdeck/runtime/node_modules/@overdeck/core/dist/cli/index.js restart --dashboard`,
    );
  });

  it('keeps the connect runtime\'s own restart line when it is not a copy', async () => {
    mocks.readDashboardCopy.mockReturnValue(null);
    mocks.updateRuntimeHome.mockReturnValue('/home/u/.overdeck');

    await updateCommand({});

    expect(printed()).toContain('Restart the dashboard to run it: /home/u/.overdeck/runtime/node_modules/.bin/pan restart --dashboard --now');
    expect(mocks.updatedPackageRoot).not.toHaveBeenCalled();
  });

  it('runs the auto-sync with the updated CLI from a copy', async () => {
    const { EventEmitter } = await import('node:events');
    mocks.autoSync = true;
    mocks.readDashboardCopy.mockReturnValue({ dir: '/home/u/.overdeck/dashboard-copies/1.0.0-aaaaaaaaaaaa', record: { sourceKind: 'npx' } });
    mocks.updateRuntimeHome.mockReturnValue('/home/u/.overdeck');
    mocks.updatedPackageRoot.mockReturnValue('/home/u/.overdeck/runtime/node_modules/@overdeck/core');
    mocks.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });

    await updateCommand({});

    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      ['/home/u/.overdeck/runtime/node_modules/@overdeck/core/dist/cli/index.js', 'sync'],
      { stdio: 'inherit' },
    );
    expect(mocks.syncCommand).not.toHaveBeenCalled();
  });

  it('keeps the in-process sync when it is not a copy', async () => {
    mocks.autoSync = true;
    mocks.readDashboardCopy.mockReturnValue(null);
    mocks.updateRuntimeHome.mockReturnValue(null);

    await updateCommand({});

    expect(mocks.syncCommand).toHaveBeenCalledWith({});
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
