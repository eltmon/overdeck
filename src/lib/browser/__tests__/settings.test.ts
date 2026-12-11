import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, normalizeBrowserConfig } from '../../config-yaml/browser.js';
import { DEFAULT_BROWSER_NETWORK } from '../../config-yaml/browser-network.js';
import {
  BrowserConfigSyntaxError,
  BrowserSettingsValidationError,
  readBrowserProfileSettings,
  saveBrowserProfileSettings,
} from '../settings.js';

// PAN-6044 WI-2: the path-scoped writer for browser.default_profile, profile_scope and identity.
// PAN-6039 WI-5 adds the General keys and executable.

const GENERAL_DEFAULTS = {
  searchEngine: DEFAULT_NORMALIZED_BROWSER.searchEngine,
  customSearchUrl: DEFAULT_NORMALIZED_BROWSER.customSearchUrl,
  openLinksIn: DEFAULT_NORMALIZED_BROWSER.openLinksIn,
  homePage: DEFAULT_NORMALIZED_BROWSER.homePage,
  defaultZoom: DEFAULT_NORMALIZED_BROWSER.defaultZoom,
  defaultAppearance: DEFAULT_NORMALIZED_BROWSER.defaultAppearance,
  defaultViewport: DEFAULT_NORMALIZED_BROWSER.defaultViewport,
  downloadsDir: DEFAULT_NORMALIZED_BROWSER.downloadsDir,
  executable: null,
  keepSessionCookies: true,
  offerToSavePasswords: true,
  passwordFillReauth: false,
  captureRetentionDays: 30,
  recordingFrameRate: 30,
  recordingShowInput: true,
  extensions: true,
  network: DEFAULT_BROWSER_NETWORK,
  desktop: DEFAULT_NORMALIZED_BROWSER.desktop,
};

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
      ...GENERAL_DEFAULTS,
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
    expect(view).toEqual({ defaultProfile: 'p-0a1b2c3d', profileScope: 'workspace', identity: 'chrome', ...GENERAL_DEFAULTS });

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
      ...GENERAL_DEFAULTS,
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

describe('browser General settings door (PAN-6039, §6.5)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6039-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sets only browser.search_engine and keeps the comment', async () => {
    const before = ['# keep me', 'browser:', '  # engine comment', '  engine: bundled', ''].join('\n');
    await writeFile(configPath, before);
    const view = await saveBrowserProfileSettings({ searchEngine: 'kagi' }, { configPath });
    expect(view.searchEngine).toBe('kagi');
    const text = await readFile(configPath, 'utf8');
    expect(text.split('\n').filter((line) => !before.split('\n').includes(line))).toEqual(['  search_engine: kagi']);
    expect(text).toContain('# keep me');
    expect(text).toContain('# engine comment');
  });

  it('writes each General key and executable, and a null home page or executable removes the key', async () => {
    const view = await saveBrowserProfileSettings(
      {
        searchEngine: 'custom',
        customSearchUrl: 'https://s.example/?q=%s',
        openLinksIn: 'system',
        homePage: 'https://start.example/',
        defaultZoom: 125,
        defaultAppearance: 'dark',
        defaultViewport: { _tag: 'Preset', presetId: 'ipad-mini', orientation: 'landscape' },
        downloadsDir: '/data/downloads',
        executable: '/usr/bin/chromium',
      },
      { configPath },
    );
    expect(view).toMatchObject({
      searchEngine: 'custom',
      customSearchUrl: 'https://s.example/?q=%s',
      openLinksIn: 'system',
      homePage: 'https://start.example/',
      defaultZoom: 125,
      defaultAppearance: 'dark',
      defaultViewport: { _tag: 'Preset', presetId: 'ipad-mini', orientation: 'landscape' },
      downloadsDir: '/data/downloads',
      executable: '/usr/bin/chromium',
    });
    expect(await readFile(configPath, 'utf8')).toContain('default_viewport: preset:ipad-mini:landscape');
    const cleared = await saveBrowserProfileSettings({ homePage: null, executable: null }, { configPath });
    expect(cleared).toMatchObject({ homePage: null, executable: null, searchEngine: 'custom' });
    const text = await readFile(configPath, 'utf8');
    expect(text).not.toContain('home_page');
    expect(text).not.toContain('executable');
  });

  it.each([
    [{ defaultZoom: 33.3 }, 'defaultZoom'],
    [{ searchEngine: 'altavista' }, 'searchEngine'],
    [{ customSearchUrl: 'https://s.example/?q=' }, 'customSearchUrl'],
    [{ homePage: 'ftp://x.example/' }, 'homePage'],
    [{ defaultViewport: { _tag: 'Freeform', width: 10, height: 10 } }, 'defaultViewport'],
    [{ downloadsDir: 'relative' }, 'downloadsDir'],
    [{ executable: 'chromium' }, 'executable'],
  ])('rejects %j naming the field, without writing', async (input, field) => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect(() => saveBrowserProfileSettings(input, { configPath })).toThrow(new RegExp(`^${field} `));
    expect(await readFile(configPath, 'utf8')).toBe('browser:\n  engine: auto\n');
  });

  it('reads a stored invalid General value as its default', async () => {
    await writeFile(configPath, 'browser:\n  default_zoom: 34\n  search_engine: bing\n  default_viewport: sideways\n');
    expect(await readBrowserProfileSettings({ configPath })).toMatchObject({
      defaultZoom: 100,
      searchEngine: 'bing',
      defaultViewport: { _tag: 'Fill' },
    });
  });
});

describe('browser keep_session_cookies setting (PAN-6045)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6045-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads true when config.yaml does not set it', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect((await readBrowserProfileSettings({ configPath })).keepSessionCookies).toBe(true);
  });

  it('saves false as browser.keep_session_cookies and reads it back', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    const saved = await saveBrowserProfileSettings({ keepSessionCookies: false }, { configPath });
    expect(saved.keepSessionCookies).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe('browser:\n  engine: auto\n  keep_session_cookies: false\n');
    expect((await readBrowserProfileSettings({ configPath })).keepSessionCookies).toBe(false);
  });

  it('rejects a value that is not a boolean, naming the field', async () => {
    expect(() => saveBrowserProfileSettings({ keepSessionCookies: 'no' }, { configPath })).toThrow(/^keepSessionCookies /);
  });
});

describe('browser saved-password settings (PAN-6046)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6046-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('defaults to offering to save and filling without the system password', async () => {
    expect(normalizeBrowserConfig(undefined, DEFAULT_NORMALIZED_BROWSER)).toMatchObject({
      offerToSavePasswords: true,
      passwordFillReauth: false,
    });
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect(await readBrowserProfileSettings({ configPath })).toMatchObject({ offerToSavePasswords: true, passwordFillReauth: false });
  });

  it('saves both keys and reads them back', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    const saved = await saveBrowserProfileSettings({ offerToSavePasswords: false, passwordFillReauth: true }, { configPath });
    expect(saved).toMatchObject({ offerToSavePasswords: false, passwordFillReauth: true });
    expect(await readFile(configPath, 'utf8')).toBe(
      'browser:\n  engine: auto\n  offer_to_save_passwords: false\n  password_fill_reauth: true\n',
    );
    expect(await readBrowserProfileSettings({ configPath })).toMatchObject({ offerToSavePasswords: false, passwordFillReauth: true });
  });

  it('throws for a value that is not a boolean, naming the key', () => {
    expect(() => normalizeBrowserConfig({ password_fill_reauth: 'yes' } as never, DEFAULT_NORMALIZED_BROWSER)).toThrow(
      'config.yaml: browser.password_fill_reauth must be true or false (got: yes)',
    );
    expect(() => normalizeBrowserConfig({ offer_to_save_passwords: 1 } as never, DEFAULT_NORMALIZED_BROWSER)).toThrow(
      'config.yaml: browser.offer_to_save_passwords must be true or false (got: 1)',
    );
    expect(() => saveBrowserProfileSettings({ offerToSavePasswords: 'no' }, { configPath })).toThrow(/^offerToSavePasswords /);
  });
});

describe('browser Captures settings (PAN-6052)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6052-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the defaults when config.yaml sets no Captures key', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect(await readBrowserProfileSettings({ configPath })).toMatchObject({
      captureRetentionDays: 30,
      recordingFrameRate: 30,
      recordingShowInput: true,
    });
  });

  it('saves recordingFrameRate 60 as browser.recording_frame_rate and reads it back', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    const saved = await saveBrowserProfileSettings({ recordingFrameRate: 60 }, { configPath });
    expect(saved.recordingFrameRate).toBe(60);
    expect(await readFile(configPath, 'utf8')).toBe('browser:\n  engine: auto\n  recording_frame_rate: 60\n');
    const both = await saveBrowserProfileSettings({ captureRetentionDays: 7, recordingShowInput: false }, { configPath });
    expect(both).toMatchObject({ captureRetentionDays: 7, recordingShowInput: false, recordingFrameRate: 60 });
  });

  it('rejects invalid values, naming the field', async () => {
    expect(() => saveBrowserProfileSettings({ recordingFrameRate: 45 }, { configPath })).toThrow(/^recordingFrameRate /);
    expect(() => saveBrowserProfileSettings({ captureRetentionDays: 0 }, { configPath })).toThrow(/^captureRetentionDays /);
    expect(() => saveBrowserProfileSettings({ captureRetentionDays: 366 }, { configPath })).toThrow(BrowserSettingsValidationError);
  });
});

describe('browser network settings door (PAN-6047)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6047-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the defaults when config.yaml does not set browser.network', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect((await readBrowserProfileSettings({ configPath })).network).toEqual(DEFAULT_BROWSER_NETWORK);
  });

  it('writes only browser.network keys and keeps the rest of the file byte for byte', async () => {
    const before = [
      '# keep me',
      'jev:',
      '  model: jev-1.13-free # trailing comment',
      'browser:',
      '  # engine comment',
      '  engine: auto',
      '  max_tabs: 8',
      'computer_use:',
      '  enabled: false',
      '',
    ].join('\n');
    await writeFile(configPath, before);
    const saved = await saveBrowserProfileSettings({ network: { localhostLabels: true } }, { configPath });
    expect(saved.network).toEqual({ ...DEFAULT_BROWSER_NETWORK, localhostLabels: true });
    const after = await readFile(configPath, 'utf8');
    expect(after).toBe(before.replace('  max_tabs: 8\n', '  max_tabs: 8\n  network:\n    localhost_labels: true\n'));
  });

  it('writes nested upstream proxy fields and keeps sibling network keys', async () => {
    await writeFile(configPath, 'browser:\n  network:\n    port_discovery: false\n');
    const saved = await saveBrowserProfileSettings(
      { network: { upstreamProxy: { url: 'socks5://127.0.0.1:1080' }, linkedRoutingExceptions: ['fly-1'] } },
      { configPath },
    );
    expect(saved.network).toEqual({
      ...DEFAULT_BROWSER_NETWORK,
      portDiscovery: false,
      linkedRoutingExceptions: ['fly-1'],
      upstreamProxy: { url: 'socks5://127.0.0.1:1080', bypass: '' },
    });
    expect((await readBrowserProfileSettings({ configPath })).network).toEqual(saved.network);
  });

  it.each([
    [{ upstreamProxy: { url: 'ftp://x' } }, /upstreamProxy\.url/],
    [{ linkedRouting: 'sideways' }, /linkedRouting/],
    [{ portDiscovery: 'yes' }, /portDiscovery/],
    [{ tunnel: true }, /network\.tunnel/],
    [{}, /at least one/],
  ])('rejects %j, naming the field', (network, message) => {
    expect(() => saveBrowserProfileSettings({ network }, { configPath })).toThrow(BrowserSettingsValidationError);
    expect(() => saveBrowserProfileSettings({ network }, { configPath })).toThrow(message);
  });
});

describe('browser settings door: extensions (PAN-6048)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6048-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads on by default and saves extensions false as browser.extensions', async () => {
    await writeFile(configPath, 'browser:\n  engine: auto\n');
    expect((await readBrowserProfileSettings({ configPath })).extensions).toBe(true);
    const saved = await saveBrowserProfileSettings({ extensions: false }, { configPath });
    expect(saved.extensions).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe('browser:\n  engine: auto\n  extensions: false\n');
  });

  it('rejects a non-boolean, naming the field', () => {
    expect(() => saveBrowserProfileSettings({ extensions: 'yes' }, { configPath })).toThrow(/^extensions must be true or false/);
  });
});
