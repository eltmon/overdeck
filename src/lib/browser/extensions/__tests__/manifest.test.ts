import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BrowserExtensionError } from '../errors.js';
import {
  readBrowserExtensionIconDataUrl,
  readBrowserExtensionManifest,
  referencesParentDirectory,
  resolveInsideExtensionDirectory,
} from '../manifest.js';
import {
  describeBrowserExtensionAccess,
  newBrowserExtensionWarnings,
  summarizeExtensionAccess,
  summarizeManifestPermissions,
  unsupportedBrowserExtensionFeatures,
} from '../permission-warnings.js';

// PAN-6048 WI-4: the manifest reader, permission warnings and unsupported features.

describe('readBrowserExtensionManifest', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6048-manifest-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const writeManifest = (manifest: unknown) => writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));

  it('refuses a version Chromium would refuse, before it can name a folder (NFR-3)', async () => {
    await writeManifest({ manifest_version: 3, name: 'Bad', version: '../../..' });
    await expect(readBrowserExtensionManifest(dir)).rejects.toMatchObject({ code: 'manifest_invalid' });
  });

  it('reads an MV3 manifest with its pages, worker, permissions and key', async () => {
    await writeManifest({
      manifest_version: 3,
      name: 'Probe',
      version: '1.2.3',
      description: 'Tests things',
      key: 'MIIBIjAN',
      icons: { '16': 'i16.png', '128': 'i128.png', '256': 'i256.png' },
      permissions: ['storage', 'tabs', 'https://legacy.example/*'],
      host_permissions: ['https://*.example.com/*'],
      optional_permissions: ['bookmarks'],
      optional_host_permissions: ['https://opt.example/*'],
      action: { default_popup: '/popup.html' },
      side_panel: { default_path: 'side.html' },
      options_ui: { page: 'options.html' },
      background: { service_worker: 'worker.js', type: 'module' },
    });
    const summary = await readBrowserExtensionManifest(dir);
    expect(summary).toMatchObject({
      name: 'Probe',
      version: '1.2.3',
      description: 'Tests things',
      iconPath: 'i128.png',
      permissions: ['storage', 'tabs'],
      hostPermissions: ['https://legacy.example/*', 'https://*.example.com/*'],
      optionalPermissions: ['bookmarks'],
      optionalHostPermissions: ['https://opt.example/*'],
      optionsPage: 'options.html',
      popupPage: '/popup.html',
      sidePanelPage: 'side.html',
      worker: { path: 'worker.js', module: true },
      key: 'MIIBIjAN',
    });
  });

  it('localizes a __MSG_ name from _locales', async () => {
    await writeManifest({ manifest_version: 3, name: '__MSG_appName__', version: '1', default_locale: 'en' });
    await mkdir(join(dir, '_locales', 'en'), { recursive: true });
    await writeFile(join(dir, '_locales', 'en', 'messages.json'), JSON.stringify({ appname: { message: 'Real Name' } }));
    expect((await readBrowserExtensionManifest(dir)).name).toBe('Real Name');
  });

  it('refuses Manifest V2 with the approved text', async () => {
    await writeManifest({ manifest_version: 2, name: 'Old', version: '1' });
    const error = await readBrowserExtensionManifest(dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserExtensionError);
    expect((error as BrowserExtensionError).code).toBe('mv2_unsupported');
    expect((error as Error).message).toContain('Overdeck supports Manifest V3 extensions only');
  });

  it('refuses a worker path that leaves the folder', async () => {
    await writeManifest({ manifest_version: 3, name: 'Escape', version: '1', background: { service_worker: '../x.js' } });
    await expect(readBrowserExtensionManifest(dir)).rejects.toMatchObject({ code: 'manifest_invalid' });
  });

  it('refuses a missing manifest and one without a name', async () => {
    await expect(readBrowserExtensionManifest(dir)).rejects.toMatchObject({ code: 'manifest_invalid' });
    await writeManifest({ manifest_version: 3, version: '1' });
    await expect(readBrowserExtensionManifest(dir)).rejects.toMatchObject({ code: 'manifest_invalid' });
  });

  it('inlines a small icon and refuses one outside the folder', async () => {
    await writeFile(join(dir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(await readBrowserExtensionIconDataUrl(dir, 'icon.png')).toBe('data:image/png;base64,iVBORw==');
    expect(await readBrowserExtensionIconDataUrl(dir, '../icon.png')).toBeNull();
    expect(await readBrowserExtensionIconDataUrl(dir, 'icon.txt')).toBeNull();
  });
});

describe('resolveInsideExtensionDirectory', () => {
  it('resolves inner paths and refuses parent escapes', () => {
    expect(resolveInsideExtensionDirectory('/ext', 'a/b.js')).toBe('/ext/a/b.js');
    expect(resolveInsideExtensionDirectory('/ext', '/a/../b.js')).toBe('/ext/b.js');
    expect(resolveInsideExtensionDirectory('/ext', '..assets/x')).toBe('/ext/..assets/x');
    expect(resolveInsideExtensionDirectory('/ext', '../x')).toBeNull();
    expect(resolveInsideExtensionDirectory('/ext', 'a/../../x')).toBeNull();
    expect(resolveInsideExtensionDirectory('/ext', '.')).toBeNull();
    expect(referencesParentDirectory('a/../b')).toBe(true);
    expect(referencesParentDirectory('a/..b')).toBe(false);
  });
});

describe('permission warnings', () => {
  it('words tabs, native messaging and all sites, and flags identity as unsupported', () => {
    const manifest = {
      permissions: ['tabs', 'nativeMessaging', 'identity'],
      host_permissions: ['<all_urls>'],
    };
    expect(summarizeExtensionAccess(manifest)).toEqual({
      warnings: [
        'Read and change all your data on all websites',
        'Communicate with cooperating native applications',
        'Read your browsing history',
      ],
      hostAccess: ['All sites'],
      unsupported: ['identity'],
    });
  });

  it('names up to three sites, then counts the rest', () => {
    expect(describeBrowserExtensionAccess([], ['https://a.test/*', 'https://*.b.test/*'])).toEqual([
      'Read and change your data on a.test, b.test',
    ]);
    expect(describeBrowserExtensionAccess([], ['https://a.test/*', 'https://b.test/*', 'https://c.test/*', 'https://d.test/*'])).toEqual([
      'Read and change your data on a.test, b.test, c.test and 1 other site',
    ]);
  });

  it('summarizes content-script matches as host access', () => {
    expect(
      summarizeManifestPermissions({ permissions: ['storage'], content_scripts: [{ matches: ['https://x.test/*'] }] }),
    ).toEqual({ permissions: ['storage'], hostPermissions: ['https://x.test/*'] });
  });

  it('finds only the warnings an update adds', () => {
    expect(
      newBrowserExtensionWarnings(
        { permissions: ['tabs', 'storage', 'downloads'], hostPermissions: ['https://a.test/*', 'https://b.test/*'] },
        { permissions: ['history'], hostPermissions: ['https://a.test/*'] },
      ),
    ).toEqual({ permissions: ['downloads'], hostPermissions: ['https://b.test/*'] });
  });

  it('flags identity and identity.email once', () => {
    expect(unsupportedBrowserExtensionFeatures(['identity', 'identity.email', 'tabs'])).toEqual(['identity']);
  });
});
