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
      agentAccess: { enabled: true, enabledSet: false, projects: {}, privateNetwork: 'loopback' },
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
      agentAccess: { enabled: true, enabledSet: false, projects: {}, privateNetwork: 'loopback' },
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
