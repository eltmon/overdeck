import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readBrowserProfileSettings, saveBrowserProfileSettings } from '../settings.js';

// PAN-6050 WI-23 (D-20): the settings door reads and writes browser.desktop.

let dir: string;
let configPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6050-settings-desktop-'));
  configPath = join(dir, 'config.yaml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('browser.desktop settings (D-20)', () => {
  it('reads native render and the preview tunnel on by default', async () => {
    expect((await readBrowserProfileSettings({ configPath })).desktop).toEqual({ nativeRender: true, previewTunnel: true, previewTunnelSet: false });
  });

  it('persists desktop.nativeRender false and keeps the other keys (ac1)', async () => {
    await writeFile(configPath, 'browser:\n  # mine\n  identity: chrome\n', 'utf8');
    const saved = await saveBrowserProfileSettings({ desktop: { nativeRender: false } }, { configPath });
    expect(saved.desktop).toMatchObject({ nativeRender: false, previewTunnel: true, previewTunnelSet: false });
    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# mine');
    expect(text).toContain('identity: chrome');
    expect(text).toMatch(/desktop:\n\s+native_render: false/);
    expect((await readBrowserProfileSettings({ configPath })).desktop.nativeRender).toBe(false);
  });

  it('records an explicit preview tunnel choice', async () => {
    const saved = await saveBrowserProfileSettings({ desktop: { previewTunnel: false } }, { configPath });
    expect(saved.desktop).toEqual({ nativeRender: true, previewTunnel: false, previewTunnelSet: true });
  });

  it('refuses a bad desktop value without writing', async () => {
    expect(() => saveBrowserProfileSettings({ desktop: { nativeRender: 'yes' } }, { configPath })).toThrow('desktop.nativeRender must be true or false');
    expect(() => saveBrowserProfileSettings({ desktop: { zoom: true } }, { configPath })).toThrow('unknown key desktop.zoom');
    expect(() => saveBrowserProfileSettings({ desktop: {} }, { configPath })).toThrow('desktop must set nativeRender or previewTunnel');
    await expect(readFile(configPath, 'utf8')).rejects.toThrow();
  });
});
