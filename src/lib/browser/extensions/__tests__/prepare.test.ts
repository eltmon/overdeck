import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BrowserExtensionError } from '../errors.js';
import { MANAGER_EXTENSION_ID, MANAGER_EXTENSION_KEY, writeManagerExtension } from '../manager-extension.js';
import {
  extensionIdFromManifestKey,
  OVERDECK_WORKER_WRAPPER_HEADER,
  prepareExtension,
  promoteGrantedPermissions,
  withModuleShimImport,
  withPageShim,
} from '../prepare.js';

// PAN-6048 WI-7: prepared folders (PRD §5.5) and the manager extension.

const NO_GRANTS = { permissions: [], hostPermissions: [] };
const SHIM_TAG = '<script src="/overdeck-page-shim.js"></script>';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const ID = extensionIdFromManifestKey(KEY);

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
}

async function hashes(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const file of await filesUnder(root)) out[file] = createHash('sha256').update(await readFile(join(root, file))).digest('hex');
  return out;
}

describe('prepareExtension (PAN-6048 §5.5)', () => {
  let base: string;
  let pristine: string;
  let root: string;

  const writeFiles = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(pristine, path)), { recursive: true });
      await writeFile(join(pristine, path), content);
    }
  };
  const prepare = (granted = NO_GRANTS) => prepareExtension({ pristineDir: pristine, profileId: 'p-0a1b2c3d', extensionId: ID, granted, root });

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'pan-6048-prepare-'));
    pristine = join(base, 'pristine');
    root = join(base, 'extensions');
    await mkdir(pristine, { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('wraps a classic worker, links untouched files and never changes the pristine folder', async () => {
    await writeFiles({
      'manifest.json': JSON.stringify({
        manifest_version: 3,
        name: 'Probe',
        version: '1',
        key: KEY,
        background: { service_worker: 'sw.js', scripts: ['firefox.js'] },
        action: { default_popup: 'popup.html' },
        web_accessible_resources: [{ resources: ['*.js'], matches: ['<all_urls>'] }],
      }),
      'sw.js': 'self.ready = 1;\n',
      'lib/util.js': 'export {};\n',
      'icon.png': 'png-bytes',
      'popup.html': '<!doctype html><html><head><title>Popup</title></head><body></body></html>',
      '_metadata/verified_contents.json': '[]',
    });
    const before = await hashes(pristine);

    const prepared = await prepare();

    expect(prepared.directory).toBe(join(root, 'prepared', 'p-0a1b2c3d', ID));
    const wrapper = await readFile(join(prepared.directory, 'sw.js'), 'utf8');
    expect(wrapper.startsWith(OVERDECK_WORKER_WRAPPER_HEADER)).toBe(true);
    const shimAt = wrapper.indexOf('importScripts("/overdeck-worker-shim.js")');
    const originalAt = wrapper.indexOf('importScripts("/overdeck-original-worker.js")');
    expect(shimAt).toBeGreaterThan(0);
    expect(originalAt).toBeGreaterThan(shimAt);
    expect(await readFile(join(prepared.directory, 'overdeck-original-worker.js'), 'utf8')).toBe('self.ready = 1;\n');

    // Linked files share the pristine inode; rewritten ones do not.
    const inode = async (path: string) => (await stat(path)).ino;
    expect(await inode(join(prepared.directory, 'icon.png'))).toBe(await inode(join(pristine, 'icon.png')));
    expect(await inode(join(prepared.directory, 'overdeck-original-worker.js'))).toBe(await inode(join(pristine, 'sw.js')));
    expect(await inode(join(prepared.directory, 'sw.js'))).not.toBe(await inode(join(pristine, 'sw.js')));
    expect(await inode(join(prepared.directory, 'popup.html'))).not.toBe(await inode(join(pristine, 'popup.html')));

    expect(await filesUnder(prepared.directory)).toEqual([
      'icon.png',
      'lib/util.js',
      'manifest.json',
      'overdeck-original-worker.js',
      'overdeck-page-shim.js',
      'overdeck-worker-shim.js',
      'popup.html',
      'sw.js',
    ]);
    const manifest = JSON.parse(await readFile(join(prepared.directory, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest.background).toEqual({ service_worker: 'sw.js' });
    expect(manifest.key).toBe(KEY);
    expect(manifest.web_accessible_resources).toEqual([{ resources: ['lib/util.js', 'sw.js'], matches: ['<all_urls>'] }]);
    expect(await hashes(pristine)).toEqual(before);
  });

  it('puts the page shim first in <head> of every page, creating <head> when missing', async () => {
    await writeFiles({
      'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Pages', version: '1', key: KEY, options_page: 'options.html' }),
      'options.html': '<html lang="en"><HEAD data-x="1"><script src="app.js"></script></HEAD><body></body></html>',
      'pages/bare.htm': '<p>no head</p>',
    });
    const prepared = await prepare();
    expect(await readFile(join(prepared.directory, 'options.html'), 'utf8')).toBe(
      `<html lang="en"><HEAD data-x="1">${SHIM_TAG}<script src="app.js"></script></HEAD><body></body></html>`,
    );
    expect(await readFile(join(prepared.directory, 'pages/bare.htm'), 'utf8')).toBe(`<head>${SHIM_TAG}</head><p>no head</p>`);
    expect(withPageShim('<!DOCTYPE html><title>x</title>')).toBe(`<!DOCTYPE html><head>${SHIM_TAG}</head><title>x</title>`);
  });

  it('imports the shim first in a module worker and adds a worker when there is none', async () => {
    await writeFiles({
      'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Module', version: '1', key: KEY, background: { service_worker: 'sw.mjs', type: 'module' } }),
      'sw.mjs': 'import "./lib.js";\n',
    });
    const prepared = await prepare();
    expect(await readFile(join(prepared.directory, 'sw.mjs'), 'utf8')).toBe('import "/overdeck-worker-shim.js";import "./lib.js";\n');
    expect(withModuleShimImport(Buffer.from('#!/usr/bin/env node\nx();')).toString()).toBe('#!/usr/bin/env node\nimport "/overdeck-worker-shim.js";x();');

    await writeFile(join(pristine, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'None', version: '1', key: KEY }));
    const none = await prepare();
    expect((none.manifest.background as Record<string, unknown>).service_worker).toBe('overdeck-worker.js');
    expect(await readFile(join(none.directory, 'overdeck-worker.js'), 'utf8')).toBe('importScripts("/overdeck-worker-shim.js");\n');
    // The module worker left the pristine folder's manifest, so the prepared copy no longer holds it.
    expect(await filesUnder(none.directory)).not.toContain('sw.mjs.overdeck-tmp');
  });

  it('promotes granted optional permissions and re-prepares when the grants change', async () => {
    await writeFiles({
      'manifest.json': JSON.stringify({
        manifest_version: 3,
        name: 'Optional',
        version: '1',
        key: KEY,
        permissions: ['storage'],
        optional_permissions: ['bookmarks'],
        optional_host_permissions: ['https://example.com/*', 'https://other.test/*'],
      }),
    });
    const granted = await prepare({ permissions: ['bookmarks'], hostPermissions: ['https://example.com/*'] });
    expect(granted.manifest).toMatchObject({
      permissions: ['storage', 'bookmarks'],
      host_permissions: ['https://example.com/*'],
      optional_permissions: [],
      optional_host_permissions: ['https://other.test/*'],
    });
    const onDisk = JSON.parse(await readFile(join(granted.directory, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(onDisk.host_permissions).toEqual(['https://example.com/*']);

    const revoked = await prepare();
    expect(revoked.manifest.optional_host_permissions).toEqual(['https://example.com/*', 'https://other.test/*']);
    expect(promoteGrantedPermissions({ a: 1 }, NO_GRANTS)).toEqual({ a: 1 });
  });

  it('removes prepared files the pristine folder no longer has', async () => {
    await writeFiles({ 'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Gone', version: '1', key: KEY }), 'old.js': '1' });
    const first = await prepare();
    expect(await filesUnder(first.directory)).toContain('old.js');
    await rm(join(pristine, 'old.js'));
    expect(await filesUnder((await prepare()).directory)).not.toContain('old.js');
  });

  it('refuses a reserved file name, a mismatched key and Manifest V2', async () => {
    await writeFiles({
      'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Clash', version: '1', key: KEY, background: { service_worker: 'js/sw.js' } }),
      'js/sw.js': '1',
      'js/overdeck-original-worker.js': '2',
    });
    await expect(prepare()).rejects.toMatchObject({ code: 'manifest_invalid' });

    await writeFile(join(pristine, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Wrong', version: '1', key: MANAGER_EXTENSION_KEY }));
    await expect(prepare()).rejects.toMatchObject({ code: 'manifest_invalid' });

    await writeFile(join(pristine, 'manifest.json'), JSON.stringify({ manifest_version: 2, name: 'Old', version: '1', key: KEY }));
    const error = await prepare().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserExtensionError);
    expect((error as BrowserExtensionError).code).toBe('mv2_unsupported');
  });
});

describe('manager extension', () => {
  it('has the id its key derives', () => {
    expect(MANAGER_EXTENSION_ID).toBe('imhkgcaaohlkmafnbcmakfigcelhmenl');
  });

  it('writes its manifest and worker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pan-6048-manager-'));
    try {
      const directory = await writeManagerExtension(root);
      const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      expect(manifest).toMatchObject({ manifest_version: 3, name: 'Overdeck', key: MANAGER_EXTENSION_KEY, permissions: ['management', 'tabs'] });
      expect(await readFile(join(directory, 'worker.js'), 'utf8')).toContain('Written by Overdeck');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
