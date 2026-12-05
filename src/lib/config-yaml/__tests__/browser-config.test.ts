import { describe, expect, it, vi } from 'vitest';

const { loadConfigSyncMock } = vi.hoisted(() => ({ loadConfigSyncMock: vi.fn() }));

vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return { ...actual, loadConfigSync: loadConfigSyncMock };
});

import { mergeConfigs, stripProjectSecurity, type YamlConfig } from '../../config-yaml.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../browser.js';
import { readBrowserConfig } from '../../browser/config.js';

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
    });
    expect(readBrowserConfig()).toEqual(DEFAULT_NORMALIZED_BROWSER);
  });

  it('readBrowserConfig returns the merged block', () => {
    loadConfigSyncMock.mockReturnValue(
      mergeConfigs({ browser: { engine: 'external', executable: '/usr/bin/chromium', sandbox: false, max_tabs: 8 } }),
    );
    expect(readBrowserConfig()).toEqual({
      engine: 'external',
      executable: '/usr/bin/chromium',
      sandbox: false,
      maxTabs: 8,
      memorySaver: { enabled: true, idleHours: 4 },
      defaultProfile: 'default',
      profileScope: 'shared',
      identity: 'standard',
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
