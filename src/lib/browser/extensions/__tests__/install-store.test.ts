import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../overdeck/infra.js';
import {
  browserExtensionsDir,
  createSqliteExtensionInstallStore,
  ensureBrowserExtensionsDir,
  isValidExtensionVersion,
  preparedProfileDirectory,
  pristineExtensionDirectory,
  type StoredExtension,
} from '../install-store.js';

// PAN-6048 WI-3: browser_extensions and browser_profile_extensions (PRD §5.3).

const ID_A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const ID_B = 'nngceckbapebfimnlniiiahkandclblb';
const ID_C = 'aapbdbdomjkkjkaonfhkkikfgjllcleb';

const install = (overrides: Partial<StoredExtension> = {}): StoredExtension => ({
  extensionId: ID_A,
  source: 'webstore',
  sourcePath: null,
  version: '1.0.0',
  manifest: { manifest_version: 3, name: 'A', version: '1.0.0' },
  installedAt: 1_000,
  updatedAt: 1_000,
  ...overrides,
});

describe('browser extension install store (PAN-6048, §5.3)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6048-install-store-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('puts, reads and lists installs; an update keeps installedAt', async () => {
    const store = createSqliteExtensionInstallStore({ warn: () => undefined });
    await store.putInstall(install());
    await store.putInstall(install({ extensionId: ID_B, source: 'unpacked', sourcePath: '/src/b', installedAt: 2_000, updatedAt: 2_000 }));
    await store.putInstall(install({ version: '1.1.0', manifest: { manifest_version: 3, name: 'A', version: '1.1.0' }, installedAt: 9_999, updatedAt: 3_000 }));

    expect(await store.getInstall(ID_A)).toEqual(
      install({ version: '1.1.0', manifest: { manifest_version: 3, name: 'A', version: '1.1.0' }, installedAt: 1_000, updatedAt: 3_000 }),
    );
    expect((await store.listInstalls()).map((row) => [row.extensionId, row.source, row.sourcePath])).toEqual([
      [ID_A, 'webstore', null],
      [ID_B, 'unpacked', '/src/b'],
    ]);
    expect(await store.getInstall(ID_C)).toBeNull();
  });

  it('skips a row with invalid manifest_json and warns once per read', async () => {
    const warn = vi.fn();
    const store = createSqliteExtensionInstallStore({ warn });
    await store.putInstall(install());
    await store.putInstall(install({ extensionId: ID_B, installedAt: 2_000 }));
    await store.putInstall(install({ extensionId: ID_C, installedAt: 3_000 }));
    getOverdeckDatabase().prepare('UPDATE browser_extensions SET manifest_json = ? WHERE extension_id = ?').run('{not json', ID_B);
    getOverdeckDatabase().prepare('UPDATE browser_extensions SET manifest_json = ? WHERE extension_id = ?').run('[1]', ID_C);

    expect((await store.listInstalls()).map((row) => row.extensionId)).toEqual([ID_A]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(`${ID_B} (manifest_json is not JSON)`);
    expect(warn.mock.calls[0]?.[0]).toContain(`${ID_C} (manifest_json is not an object)`);
  });

  it('setProfileState persists enabled, pinned and granted per (profile, extension)', async () => {
    const store = createSqliteExtensionInstallStore({ now: () => 5_000, warn: () => undefined });
    await store.setProfileState('default', ID_A, { enabled: true });
    await store.setProfileState('default', ID_A, { pinned: true, granted: { permissions: ['tabs'], hostPermissions: ['https://x.test/*'] } });
    await store.setProfileState('p-0a1b2c3d', ID_A, { pinned: true });

    // A fresh store over the same database reads the same values.
    const reread = createSqliteExtensionInstallStore({ warn: () => undefined });
    expect(await reread.getProfileState('default', ID_A)).toEqual({
      profileId: 'default',
      extensionId: ID_A,
      enabled: true,
      pinned: true,
      granted: { permissions: ['tabs'], hostPermissions: ['https://x.test/*'] },
      updatedAt: 5_000,
    });
    expect(await reread.getProfileState('p-0a1b2c3d', ID_A)).toMatchObject({
      enabled: false,
      pinned: true,
      granted: { permissions: [], hostPermissions: [] },
    });
    expect((await reread.listProfileStates('default')).map((row) => row.extensionId)).toEqual([ID_A]);
    expect(await reread.listProfileStates()).toHaveLength(2);
  });

  it('skips a profile row with damaged granted_json and warns once per read', async () => {
    const warn = vi.fn();
    const store = createSqliteExtensionInstallStore({ warn });
    await store.setProfileState('default', ID_A, { enabled: true });
    await store.setProfileState('default', ID_B, { enabled: true });
    getOverdeckDatabase()
      .prepare('UPDATE browser_profile_extensions SET granted_json = ? WHERE extension_id = ?')
      .run('{"permissions":"tabs"}', ID_B);

    expect((await store.listProfileStates('default')).map((row) => row.extensionId)).toEqual([ID_A]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('deleteInstall removes the install and its row in every profile', async () => {
    const store = createSqliteExtensionInstallStore({ warn: () => undefined });
    await store.putInstall(install());
    await store.setProfileState('default', ID_A, { enabled: true });
    await store.setProfileState('p-0a1b2c3d', ID_A, { enabled: true });
    await store.setProfileState('default', ID_B, { enabled: true });

    await store.deleteInstall(ID_A);

    expect(await store.getInstall(ID_A)).toBeNull();
    expect((await store.listProfileStates()).map((row) => row.extensionId)).toEqual([ID_B]);
  });

  it('deleteProfileRows removes one profile and keeps the others', async () => {
    const store = createSqliteExtensionInstallStore({ warn: () => undefined });
    await store.setProfileState('p-0a1b2c3d', ID_A, { enabled: true });
    await store.setProfileState('p-0a1b2c3d', ID_B, { enabled: true });
    await store.setProfileState('default', ID_A, { enabled: true });

    await store.deleteProfileRows('p-0a1b2c3d');

    expect((await store.listProfileStates()).map((row) => [row.profileId, row.extensionId])).toEqual([['default', ID_A]]);
  });

  it('names the extensions directories and creates the root with mode 0700', async () => {
    expect(browserExtensionsDir()).toBe(join(home, 'browser', 'extensions'));
    expect(preparedProfileDirectory('/x/extensions', 'p-0a1b2c3d')).toBe('/x/extensions/prepared/p-0a1b2c3d');
    expect(preparedProfileDirectory('/x/extensions', 'a/b')).toBe('/x/extensions/prepared/a%2Fb');
    expect(preparedProfileDirectory('/x/extensions', '..')).toBe('/x/extensions/prepared/%2E%2E');
    const root = await ensureBrowserExtensionsDir();
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });
});

describe('extension versions (PAN-6048 review, NFR-3)', () => {
  it('accepts Chromium versions and refuses anything else', () => {
    for (const version of ['1', '1.0', '2026.1204.2038', '65535.0.0.1']) expect(isValidExtensionVersion(version)).toBe(true);
    for (const version of ['', '1.2.3.4.5', '65536', '1.-2', '1.a', '../../..', '1..2', ' 1']) expect(isValidExtensionVersion(version)).toBe(false);
  });

  it('never joins an invalid store version into a folder path', () => {
    expect(() => pristineExtensionDirectory('/root', { extensionId: 'cjpalhdlnbpafiamejdnhcphjbkeiagm', source: 'webstore', sourcePath: null, version: '../../..' })).toThrow(/not valid/);
  });
});
