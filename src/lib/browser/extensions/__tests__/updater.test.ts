import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../../overdeck/infra.js';
import { extensionIdFromPublicKey, verifyCrx3 } from '../crx.js';
import { createSqliteExtensionInstallStore, pristineExtensionDirectory, type StoredExtension } from '../install-store.js';
import { makeBrowserExtensions, type BrowserExtensionsDeps } from '../service.js';
import { createExtensionUpdater, type ExtensionUpdaterDeps } from '../updater.js';
import { buildTestCrx, generateCrxTestKey } from './crx-fixture.js';

// PAN-6048 WI-13: Web Store auto-update and held updates (D-20).

const KEY = generateCrxTestKey('ecdsa');
const ID = extensionIdFromPublicKey(KEY.publicKeyDer);
const CODEBASE = 'https://clients2.googleusercontent.com/crx/blobs/x/extension_2_0.crx';
const MANIFEST_V1 = { manifest_version: 3, name: 'Store', version: '1.0', permissions: ['storage'], key: KEY.publicKeyDer.toString('base64') };

const crxFor = (manifest: Record<string, unknown>) =>
  buildTestCrx({ archive: Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)) })), developerKey: KEY, signers: [KEY] });

const updateXml = (version: string | null) =>
  `<gupdate protocol="2.0"><app appid="${ID}" status="ok">${
    version === null ? '<updatecheck status="noupdate"/>' : `<updatecheck codebase="${CODEBASE}" status="ok" version="${version}"/>`
  }</app></gupdate>`;

describe('extension updater (D-20)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let root: string;
  let install: StoredExtension;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6048-updater-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    root = join(home, 'extensions');
    install = { extensionId: ID, source: 'webstore', sourcePath: null, version: '1.0', manifest: MANIFEST_V1, installedAt: 1, updatedAt: 1 };
    const pristine = pristineExtensionDirectory(root, install);
    mkdirSync(pristine, { recursive: true });
    writeFileSync(join(pristine, 'manifest.json'), JSON.stringify(MANIFEST_V1));
    const store = createSqliteExtensionInstallStore({ warn: () => undefined });
    await store.putInstall(install);
    await store.setProfileState('default', ID, { enabled: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  function updaterDeps(next: Record<string, unknown> | null, overrides: Partial<ExtensionUpdaterDeps> = {}): ExtensionUpdaterDeps {
    return {
      store: createSqliteExtensionInstallStore({ warn: () => undefined }),
      root,
      engineVersion: async () => '153.0.8010.12',
      enabled: async () => true,
      reload: vi.fn(async () => undefined),
      download: async () => verifyCrx3(crxFor(next ?? MANIFEST_V1), { expectedExtensionId: ID, requirePublisherProof: false }),
      fetcher: vi.fn(async () => new Response(updateXml(next === null ? null : String(next.version)))),
      now: () => 5_000,
      warn: () => undefined,
      ...overrides,
    };
  }

  it('checks 60 s after it starts, then every 5 h', async () => {
    vi.useFakeTimers();
    const deps = updaterDeps(null);
    const updater = createExtensionUpdater(deps);
    updater.start();
    updater.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(deps.fetcher).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000 - 60_000);
    expect(deps.fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deps.fetcher).toHaveBeenCalledTimes(2);
    updater.stop();
  });

  it('installs an update with no new warnings and reloads it where it runs', async () => {
    const deps = updaterDeps({ ...MANIFEST_V1, version: '2.0' });
    const updater = createExtensionUpdater(deps);
    expect(await updater.checkNow()).toEqual({ checked: 1, held: 0, updated: 1 });
    expect(deps.reload).toHaveBeenCalledWith(ID);
    const stored = await createSqliteExtensionInstallStore().getInstall(ID);
    expect(stored?.version).toBe('2.0');
    expect(existsSync(pristineExtensionDirectory(root, { ...install, version: '2.0' }))).toBe(true);
    expect(existsSync(pristineExtensionDirectory(root, install))).toBe(false);
  });

  it('holds an update that adds <all_urls> until a person applies it', async () => {
    const deps = updaterDeps({ ...MANIFEST_V1, version: '2.0', host_permissions: ['<all_urls>'] });
    const updater = createExtensionUpdater(deps);
    expect(await updater.checkNow()).toEqual({ checked: 1, held: 1, updated: 0 });
    expect(await updater.checkNow()).toEqual({ checked: 1, held: 1, updated: 0 });

    const service = makeBrowserExtensions({
      store: createSqliteExtensionInstallStore({ warn: () => undefined }),
      root,
      updater: () => updater,
      runtime: async () => null,
      runtimes: async () => [],
      nativeHosts: async () => ({ hosts: [], message: null }),
      now: () => 6_000,
      warn: () => undefined,
    } as unknown as BrowserExtensionsDeps);
    const before = await service.view(ID);
    expect(before.version).toBe('1.0');
    expect(before.heldUpdate).toEqual({ version: '2.0', newWarnings: ['Read and change all your data on all websites'] });
    expect(deps.reload).not.toHaveBeenCalled();

    const after = await service.applyHeldUpdate(ID);
    expect(after.version).toBe('2.0');
    expect(after.heldUpdate).toBeNull();
    expect(deps.reload).toHaveBeenCalledWith(ID);
    await expect(service.applyHeldUpdate(ID)).rejects.toMatchObject({ code: 'request_not_pending' });
  });

  it('forgets a held update when the store no longer offers it, and does nothing while extensions are off', async () => {
    const offered = updaterDeps({ ...MANIFEST_V1, version: '2.0', host_permissions: ['<all_urls>'] });
    const updater = createExtensionUpdater(offered);
    await updater.checkNow();
    expect(updater.held(ID)).not.toBeNull();
    const withdrawn = createExtensionUpdater({ ...offered, fetcher: vi.fn(async () => new Response(updateXml(null))) });
    expect(await withdrawn.checkNow()).toEqual({ checked: 1, held: 0, updated: 0 });

    const off = updaterDeps({ ...MANIFEST_V1, version: '2.0' }, { enabled: async () => false });
    expect(await createExtensionUpdater(off).checkNow()).toEqual({ checked: 0, held: 0, updated: 0 });
    expect(off.fetcher).not.toHaveBeenCalled();
  });
});
