import { describe, expect, it, vi } from 'vitest';

const { loadConfigSyncMock } = vi.hoisted(() => ({ loadConfigSyncMock: vi.fn() }));

vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return { ...actual, loadConfigSync: loadConfigSyncMock };
});

import { mergeConfigs, stripProjectSecurity, type YamlConfig } from '../../config-yaml.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_NORMALIZED_BROWSER,
  normalizeBrowserConfig,
  normalizeBrowserDesktop,
  parseBrowserViewportSetting,
  type YamlBrowserConfig,
} from '../browser.js';
import { readBrowserConfig } from '../../browser/config.js';
import { DEFAULT_BROWSER_NETWORK, isUpstreamProxyUrl, normalizeBrowserNetwork, validateBrowserNetworkInput } from '../browser-network.js';

describe('config-yaml browser block (PAN-6037)', () => {
  it('readBrowserConfig returns the defaults when no browser: block is set', () => {
    loadConfigSyncMock.mockReturnValue(mergeConfigs(null));
    expect(readBrowserConfig()).toEqual({
      engine: 'auto',
      executable: null,
      sandbox: true,
      maxTabs: 32,
      memorySaver: { enabled: true, idleHours: 4 },
      defaultProfile: 'default',
      profileScope: 'shared',
      identity: 'standard',
      searchEngine: 'duckduckgo',
      customSearchUrl: '',
      openLinksIn: 'overdeck',
      homePage: null,
      defaultZoom: 100,
      defaultAppearance: 'system',
      defaultViewport: { _tag: 'Fill' },
      downloadsDir: join(homedir(), 'Downloads'),
      agentAccess: { enabled: true, enabledSet: false, projects: {}, privateNetwork: 'loopback' },
      cookieImport: true,
      cookieImportSet: false,
      extensions: true,
      extensionsSet: false,
      keepSessionCookies: true,
      offerToSavePasswords: true,
      passwordFillReauth: false,
      captureRetentionDays: 30,
      recordingFrameRate: 30,
      recordingShowInput: true,
      desktop: { nativeRender: true, previewTunnel: true, previewTunnelSet: false },
      network: {
        portDiscovery: true,
        localhostLabels: false,
        linkedRouting: 'linked',
        linkedRoutingExceptions: [],
        remoteAgents: true,
        remoteAgentsExceptions: [],
        upstreamProxy: { url: '', bypass: '' },
        phoneTunnel: true,
      },
    });
    expect(readBrowserConfig()).toEqual(DEFAULT_NORMALIZED_BROWSER);
  });

  it('readBrowserConfig returns the merged block', () => {
    loadConfigSyncMock.mockReturnValue(
      mergeConfigs({ browser: { engine: 'external', executable: '/usr/bin/chromium', sandbox: false, max_tabs: 8 } }),
    );
    expect(readBrowserConfig()).toEqual({
      ...DEFAULT_NORMALIZED_BROWSER,
      engine: 'external',
      executable: '/usr/bin/chromium',
      sandbox: false,
      maxTabs: 8,
    });
  });

  it('clamps idle_hours to 1-168 whole hours', () => {
    const at = (idle_hours: number) =>
      mergeConfigs({ browser: { memory_saver: { idle_hours } } }).config.browser?.memorySaver.idleHours;
    expect(at(0)).toBe(1);
    expect(at(500)).toBe(168);
    expect(at(2.6)).toBe(3);
  });

  it('keeps memory_saver.enabled false', () => {
    const { config } = mergeConfigs({ browser: { memory_saver: { enabled: false } } });
    expect(config.browser?.memorySaver).toEqual({ enabled: false, idleHours: 4 });
  });

  it('reads default_profile, profile_scope and identity (PAN-6044)', () => {
    const { config } = mergeConfigs({
      browser: { default_profile: ' p-0a1b2c3d ', profile_scope: 'workspace', identity: 'chrome' },
    });
    expect(config.browser).toMatchObject({ defaultProfile: 'p-0a1b2c3d', profileScope: 'workspace', identity: 'chrome' });
  });

  it('accepts every profile_scope and identity value (PAN-6044)', () => {
    for (const profile_scope of ['shared', 'project', 'workspace'] as const) {
      expect(mergeConfigs({ browser: { profile_scope } }).config.browser?.profileScope).toBe(profile_scope);
    }
    for (const identity of ['standard', 'chrome'] as const) {
      expect(mergeConfigs({ browser: { identity } }).config.browser?.identity).toBe(identity);
    }
  });

  it('throws on an unknown identity with the exact message (PAN-6044)', () => {
    expect(() => mergeConfigs({ browser: { identity: 'firefox' } } as unknown as YamlConfig)).toThrow(
      'config.yaml: browser.identity must be one of standard, chrome (got: firefox)',
    );
  });

  it('throws on an unknown profile_scope (PAN-6044)', () => {
    expect(() => mergeConfigs({ browser: { profile_scope: 'global' } } as unknown as YamlConfig)).toThrow(
      'config.yaml: browser.profile_scope must be one of shared, project, workspace (got: global)',
    );
  });

  it('throws on an empty default_profile (PAN-6044)', () => {
    expect(() => mergeConfigs({ browser: { default_profile: '  ' } } as unknown as YamlConfig)).toThrow(
      /browser\.default_profile must be a profile id/,
    );
  });

  it('parses browser.agent_access (PAN-6042)', () => {
    const { config } = mergeConfigs({
      browser: { agent_access: { enabled: false, projects: { acme: true, beta: false }, private_network: 'none' } },
    });
    expect(config.browser?.agentAccess).toEqual({
      enabled: false,
      enabledSet: true,
      projects: { acme: true, beta: false },
      privateNetwork: 'none',
    });
    expect(mergeConfigs({ browser: { agent_access: {} } }).config.browser?.agentAccess).toEqual(
      DEFAULT_NORMALIZED_BROWSER.agentAccess,
    );
  });

  it('throws on an unknown engine', () => {
    expect(() => mergeConfigs({ browser: { engine: 'chrome' } } as unknown as YamlConfig)).toThrow(
      'config.yaml: browser.engine must be one of auto, bundled, external',
    );
  });

  it.each([
    [{ executable: 'chromium' }, /browser\.executable must be an absolute path/],
    [{ sandbox: 'yes' }, /browser\.sandbox must be true or false/],
    [{ max_tabs: 0 }, /browser\.max_tabs must be a whole number from 1 to 64/],
    [{ max_tabs: 65 }, /browser\.max_tabs must be a whole number from 1 to 64/],
    [{ memory_saver: { idle_hours: 'often' } }, /browser\.memory_saver\.idle_hours must be a number/],
    [{ memory_saver: [] }, /browser\.memory_saver must be a mapping/],
    [{ agent_access: { private_network: 'lan' } }, /browser\.agent_access\.private_network must be one of loopback, all, none/],
    [{ agent_access: { enabled: 'no' } }, /browser\.agent_access\.enabled must be true or false/],
    [{ agent_access: { projects: { acme: 'off' } } }, /browser\.agent_access\.projects\.acme must be true or false/],
    [{ agent_access: { projects: [] } }, /browser\.agent_access\.projects must be a mapping/],
    [{ agent_access: 'on' }, /browser\.agent_access must be a mapping/],
  ])('throws on invalid %j', (browser, message) => {
    expect(() => mergeConfigs({ browser } as unknown as YamlConfig)).toThrow(message);
  });

  it('throws when browser is not a mapping', () => {
    expect(() => mergeConfigs({ browser: [] } as unknown as YamlConfig)).toThrow(/browser must be a mapping/);
  });

  it('a project-layer browser block is stripped by stripProjectSecurity (D-7)', () => {
    const stripped = stripProjectSecurity({ browser: { executable: '/x' }, jev: {} });
    expect(stripped).toEqual({ jev: {} });
    expect(stripped).not.toHaveProperty('browser');
    expect(mergeConfigs(stripped).config.browser).toBeUndefined();
  });
});

describe('config-yaml browser General keys (PAN-6039, §6.5)', () => {
  const normalize = (block: Record<string, unknown>) =>
    normalizeBrowserConfig(block as YamlBrowserConfig, DEFAULT_NORMALIZED_BROWSER);

  it('defaults searchEngine, openLinksIn, defaultZoom and downloadsDir when no keys are set', () => {
    expect(normalize({})).toMatchObject({
      searchEngine: 'duckduckgo',
      openLinksIn: 'overdeck',
      defaultZoom: 100,
      downloadsDir: join(homedir(), 'Downloads'),
    });
  });

  it('reads each valid value', () => {
    expect(
      normalize({
        search_engine: 'custom',
        custom_search_url: ' https://s.example/?q=%s ',
        open_links_in: 'system',
        home_page: 'https://start.example/',
        default_zoom: 125,
        default_appearance: 'dark',
        default_viewport: 'preset:iphone-se:landscape',
        downloads_dir: '/data/downloads',
      }),
    ).toMatchObject({
      searchEngine: 'custom',
      customSearchUrl: 'https://s.example/?q=%s',
      openLinksIn: 'system',
      homePage: 'https://start.example/',
      defaultZoom: 125,
      defaultAppearance: 'dark',
      defaultViewport: { _tag: 'Preset', presetId: 'iphone-se', orientation: 'landscape' },
      downloadsDir: '/data/downloads',
    });
    expect(normalize({ home_page: null, custom_search_url: '' })).toMatchObject({ homePage: null, customSearchUrl: '' });
  });

  it.each([
    [{ search_engine: 'altavista' }, 'browser.search_engine'],
    [{ custom_search_url: 'https://s.example/?q=' }, 'browser.custom_search_url'],
    [{ open_links_in: 'tab' }, 'browser.open_links_in'],
    [{ home_page: 'ftp://x.example/' }, 'browser.home_page'],
    [{ default_zoom: 33.3 }, 'browser.default_zoom'],
    [{ default_appearance: 'sepia' }, 'browser.default_appearance'],
    [{ default_viewport: 'preset:nokia' }, 'browser.default_viewport'],
    [{ default_viewport: 'freeform:100x100' }, 'browser.default_viewport'],
    [{ downloads_dir: 'Downloads' }, 'browser.downloads_dir'],
  ])('throws naming the key for %j', (block, key) => {
    expect(() => normalize(block)).toThrow(key);
  });

  it('parses every default_viewport form', () => {
    expect(parseBrowserViewportSetting('fill')).toEqual({ _tag: 'Fill' });
    expect(parseBrowserViewportSetting('preset:pixel-7')).toEqual({ _tag: 'Preset', presetId: 'pixel-7', orientation: 'portrait' });
    expect(parseBrowserViewportSetting('freeform:800x600')).toEqual({ _tag: 'Freeform', width: 800, height: 600 });
    expect(parseBrowserViewportSetting('freeform:3840x3840')).toBeNull();
  });
});

describe('config-yaml browser Captures keys (PAN-6052, D-3, D-5, D-7)', () => {
  const normalize = (block: YamlBrowserConfig) => normalizeBrowserConfig(block, DEFAULT_NORMALIZED_BROWSER);

  it('defaults to 30 days, 30 fps and input shown', () => {
    expect(normalize({})).toMatchObject({ captureRetentionDays: 30, recordingFrameRate: 30, recordingShowInput: true });
  });

  it('reads valid values', () => {
    expect(normalize({ capture_retention_days: 365, recording_frame_rate: 60, recording_show_input: false })).toMatchObject({
      captureRetentionDays: 365,
      recordingFrameRate: 60,
      recordingShowInput: false,
    });
    expect(normalize({ capture_retention_days: 1 }).captureRetentionDays).toBe(1);
  });

  it('rejects out-of-range values with a message naming the key', () => {
    expect(() => normalize({ capture_retention_days: 0 })).toThrow(
      'config.yaml: browser.capture_retention_days must be a whole number from 1 to 365 (got: 0)',
    );
    expect(() => normalize({ capture_retention_days: 366 })).toThrow(/browser\.capture_retention_days .*\(got: 366\)/);
    expect(() => normalize({ capture_retention_days: 2.5 })).toThrow(/browser\.capture_retention_days/);
    expect(() => normalize({ recording_frame_rate: 45 })).toThrow('config.yaml: browser.recording_frame_rate must be 30 or 60 (got: 45)');
    expect(() => normalize({ recording_show_input: 'yes' as unknown as boolean })).toThrow(
      'config.yaml: browser.recording_show_input must be true or false (got: yes)',
    );
  });
});

describe('config-yaml browser.network block (PAN-6047)', () => {
  const network = (block: unknown, warn = vi.fn()) =>
    normalizeBrowserNetwork(block, DEFAULT_BROWSER_NETWORK, warn);

  it('reads the set keys over the defaults', () => {
    loadConfigSyncMock.mockReturnValue(
      mergeConfigs({
        browser: {
          network: {
            port_discovery: false,
            linked_routing: 'local',
            linked_routing_exceptions: ['fly-1'],
            upstream_proxy: { url: 'socks5://127.0.0.1:1080', bypass: '<local>' },
          },
        },
      }),
    );
    expect(readBrowserConfig().network).toEqual({
      ...DEFAULT_BROWSER_NETWORK,
      portDiscovery: false,
      linkedRouting: 'local',
      linkedRoutingExceptions: ['fly-1'],
      upstreamProxy: { url: 'socks5://127.0.0.1:1080', bypass: '<local>' },
    });
  });

  it('reads phone_tunnel: true when absent and false when set off (PAN-6051)', () => {
    expect(DEFAULT_BROWSER_NETWORK.phoneTunnel).toBe(true);
    expect(network({}).phoneTunnel).toBe(true);
    expect(network({ phone_tunnel: false }).phoneTunnel).toBe(false);
  });

  it('warns once and keeps the current value for phone_tunnel: maybe, and the settings door refuses it (PAN-6051)', () => {
    const warn = vi.fn();
    expect(network({ phone_tunnel: 'maybe' }, warn).phoneTunnel).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('browser.network.phone_tunnel must be true or false');
    expect(() => validateBrowserNetworkInput({ phoneTunnel: 'maybe' })).toThrow('network.phoneTunnel must be true or false');
    expect(validateBrowserNetworkInput({ phoneTunnel: false })).toEqual([{ path: ['phone_tunnel'], value: false }]);
  });

  it('never prints proxy credentials in a warning', () => {
    const warn = vi.fn();
    const proxyUrl = ['ftp://', 'alice', ':', 's3cret', '@proxy:21'].join('');
    network({ upstream_proxy: { url: proxyUrl } }, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('ftp://***@proxy:21');
    expect(warn.mock.calls[0]?.[0]).not.toContain('s3cret');
  });

  it('falls back to linked and logs one warning for linked_routing: sideways', () => {
    const warn = vi.fn();
    expect(network({ linked_routing: 'sideways' }, warn).linkedRouting).toBe('linked');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('browser.network.linked_routing');
  });

  it('keeps loading the rest of browser: when a network value is invalid', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const config = normalizeBrowserConfig(
        { max_tabs: 8, network: { port_discovery: 'yes', upstream_proxy: { url: 'ftp://x' } } } as unknown as YamlBrowserConfig,
        DEFAULT_NORMALIZED_BROWSER,
      );
      expect(config.maxTabs).toBe(8);
      expect(config.network).toEqual(DEFAULT_BROWSER_NETWORK);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('accepts only http, https, socks and socks5 proxy URLs', () => {
    expect(isUpstreamProxyUrl('')).toBe(true);
    expect(isUpstreamProxyUrl('http://proxy:3128')).toBe(true);
    expect(isUpstreamProxyUrl('socks5://127.0.0.1:1080')).toBe(true);
    expect(isUpstreamProxyUrl('ftp://x')).toBe(false);
    expect(isUpstreamProxyUrl('proxy:3128')).toBe(false);
  });
});

describe('config-yaml browser.extensions (PAN-6048, D-6)', () => {
  const normalize = (block: YamlBrowserConfig) => normalizeBrowserConfig(block, DEFAULT_NORMALIZED_BROWSER);

  it('defaults to on and not set', () => {
    expect(normalize({})).toMatchObject({ extensions: true, extensionsSet: false });
  });

  it('reads true and false and marks the key set', () => {
    expect(normalize({ extensions: false })).toMatchObject({ extensions: false, extensionsSet: true });
    expect(normalize({ extensions: true })).toMatchObject({ extensions: true, extensionsSet: true });
  });

  it('rejects a non-boolean with the exact message', () => {
    expect(() => normalize({ extensions: 'yes' as unknown as boolean })).toThrow(
      'config.yaml: browser.extensions must be true or false (got: yes)',
    );
  });
});

describe('config-yaml browser.desktop block (PAN-6050 D-20)', () => {
  const DESKTOP_DEFAULTS = DEFAULT_NORMALIZED_BROWSER.desktop;

  it('defaults native_render and preview_tunnel to true when no browser.desktop block is set', () => {
    loadConfigSyncMock.mockReturnValue(mergeConfigs({ browser: { max_tabs: 8 } }));
    expect(readBrowserConfig().desktop).toEqual({ nativeRender: true, previewTunnel: true, previewTunnelSet: false });
  });

  it('reads the set keys and records that config sets preview_tunnel', () => {
    loadConfigSyncMock.mockReturnValue(mergeConfigs({ browser: { desktop: { native_render: false, preview_tunnel: false } } }));
    expect(readBrowserConfig().desktop).toEqual({ nativeRender: false, previewTunnel: false, previewTunnelSet: true });
  });

  it('warns once and keeps the default for native_render: "yes"', () => {
    const warn = vi.fn();
    expect(normalizeBrowserDesktop({ native_render: 'yes' }, DESKTOP_DEFAULTS, warn)).toEqual(DESKTOP_DEFAULTS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('browser.desktop.native_render must be true or false (got: yes)');
  });

  it('does not count an invalid preview_tunnel as set', () => {
    const warn = vi.fn();
    expect(normalizeBrowserDesktop({ preview_tunnel: 1 }, DESKTOP_DEFAULTS, warn)).toEqual(DESKTOP_DEFAULTS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps loading the rest of browser: when a desktop value is invalid', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const config = normalizeBrowserConfig(
        { max_tabs: 8, desktop: { native_render: 'yes' } } as unknown as YamlBrowserConfig,
        DEFAULT_NORMALIZED_BROWSER,
      );
      expect(config.maxTabs).toBe(8);
      expect(config.desktop).toEqual(DESKTOP_DEFAULTS);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
