import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BrowserConfigSyntaxError,
  BrowserSettingsValidationError,
  readBrowserProfileSettings,
  saveBrowserProfileSettings,
} from '../settings.js';

// PAN-6044 WI-2: the path-scoped writer for browser.default_profile, profile_scope and identity.

describe('browser profile settings door (PAN-6044)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6044-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the defaults when config.yaml is missing', async () => {
    expect(await readBrowserProfileSettings({ configPath })).toEqual({
      defaultProfile: 'default',
      profileScope: 'shared',
      identity: 'standard',
    });
  });

  it('writes only the three paths and keeps comments and other keys', async () => {
    await writeFile(
      configPath,
      [
        '# keep me',
        'jev:',
        '  model: jev-1.13-free',
        'browser:',
        '  # engine comment',
        '  engine: bundled',
        '  max_tabs: 8',
        '',
      ].join('\n'),
    );

    const view = await saveBrowserProfileSettings(
      { defaultProfile: 'p-0a1b2c3d', profileScope: 'workspace', identity: 'chrome' },
      { configPath },
    );
    expect(view).toEqual({ defaultProfile: 'p-0a1b2c3d', profileScope: 'workspace', identity: 'chrome' });

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('model: jev-1.13-free');
    expect(text).toContain('# engine comment');
    expect(text).toContain('engine: bundled');
    expect(text).toContain('max_tabs: 8');
    expect(text).toContain('default_profile: p-0a1b2c3d');
    expect(text).toContain('profile_scope: workspace');
    expect(text).toContain('identity: chrome');
    expect(await readBrowserProfileSettings({ configPath })).toEqual(view);
  });

  it('writes one key without touching the other two', async () => {
    await writeFile(configPath, 'browser:\n  identity: chrome\n  default_profile: p-11111111\n');
    await saveBrowserProfileSettings({ profileScope: 'project' }, { configPath });
    expect(await readBrowserProfileSettings({ configPath })).toEqual({
      defaultProfile: 'p-11111111',
      profileScope: 'project',
      identity: 'chrome',
    });
  });

  it('creates the browser block when it is missing', async () => {
    await writeFile(configPath, 'jev:\n  model: x\n');
    await saveBrowserProfileSettings({ identity: 'chrome' }, { configPath });
    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('jev:');
    expect(text).toMatch(/browser:\n\s+identity: chrome/);
  });

  it('writes the file with mode 0600', async () => {
    await saveBrowserProfileSettings({ identity: 'standard' }, { configPath });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it.each([
    [null],
    [[]],
    [{}],
    [{ identity: 'firefox' }],
    [{ profileScope: 'global' }],
    [{ defaultProfile: '' }],
    [{ defaultProfile: 7 }],
    [{ engine: 'bundled' }],
  ])('rejects invalid input %j without writing', (input) => {
    expect(() => saveBrowserProfileSettings(input, { configPath })).toThrow(BrowserSettingsValidationError);
  });

  it('refuses to write over a YAML syntax error', async () => {
    const broken = 'browser:\n  identity: [standard\n';
    await writeFile(configPath, broken);
    await expect(saveBrowserProfileSettings({ identity: 'chrome' }, { configPath })).rejects.toBeInstanceOf(
      BrowserConfigSyntaxError,
    );
    expect(await readFile(configPath, 'utf8')).toBe(broken);
  });
});
