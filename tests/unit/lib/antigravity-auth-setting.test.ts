/**
 * PAN-6434 D13: the Antigravity auth setting writer edits only
 * models.providers.google.antigravity_auth in config.yaml.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const { clearConfigCache } = vi.hoisted(() => ({ clearConfigCache: vi.fn() }));

vi.mock('../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/config-yaml.js')>()),
  clearConfigCache,
}));

import { saveAntigravityAuthSetting } from '../../../src/lib/antigravity-auth-setting.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6434-auth-setting-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const configPath = () => join(home, 'config.yaml');
const readText = () => readFileSync(configPath(), 'utf8');
const readGoogle = () => (parse(readText()) as { models: { providers: { google: unknown } } }).models.providers.google;

describe('saveAntigravityAuthSetting (PAN-6434 D13)', () => {
  it('turns a scalar google: true into a block with the setting', async () => {
    writeFileSync(configPath(), 'models:\n  providers:\n    google: true\n');
    await saveAntigravityAuthSetting('google-sign-in');
    expect(readGoogle()).toEqual({ enabled: true, antigravity_auth: 'google-sign-in' });
  });

  it('keeps enabled: false when the scalar was false', async () => {
    writeFileSync(configPath(), 'models:\n  providers:\n    google: false\n');
    await saveAntigravityAuthSetting('api-key');
    expect(readGoogle()).toEqual({ enabled: false, antigravity_auth: 'api-key' });
  });

  it('creates the block in an empty or missing config', async () => {
    await saveAntigravityAuthSetting('agent-platform');
    expect(readGoogle()).toEqual({ antigravity_auth: 'agent-platform' });
  });

  it('replaces an existing value', async () => {
    writeFileSync(configPath(), 'models:\n  providers:\n    google:\n      enabled: true\n      antigravity_auth: api-key\n');
    await saveAntigravityAuthSetting('google-sign-in');
    expect(readGoogle()).toEqual({ enabled: true, antigravity_auth: 'google-sign-in' });
  });

  it('removes the key for auto and keeps api_key, harness, other keys and comments', async () => {
    writeFileSync(configPath(), [
      '# operator notes',
      'models:',
      '  providers:',
      '    google:',
      '      enabled: true',
      '      api_key: test-gemini-key # literal key',
      '      harness: pi',
      '      antigravity_auth: google-sign-in',
      '    anthropic: true',
      'tts:',
      '  enabled: false',
      '',
    ].join('\n'));
    await saveAntigravityAuthSetting('auto');
    const text = readText();
    expect(readGoogle()).toEqual({ enabled: true, api_key: 'test-gemini-key', harness: 'pi' });
    expect(text).toContain('# operator notes');
    expect(text).toContain('# literal key');
    expect(parse(text)).toMatchObject({ models: { providers: { anthropic: true } }, tts: { enabled: false } });
  });

  it('leaves a scalar google untouched for auto', async () => {
    writeFileSync(configPath(), 'models:\n  providers:\n    google: true\n');
    await saveAntigravityAuthSetting('auto');
    expect(readGoogle()).toBe(true);
  });
});

describe('saveAntigravityAuthSetting and the config cache', () => {
  it('clears the config cache after the write, so the next Settings save copies the new value', async () => {
    writeFileSync(configPath(), 'models:\n  providers:\n    google: true\n');
    clearConfigCache.mockClear();
    clearConfigCache.mockImplementation(() => {
      expect(readGoogle()).toEqual({ enabled: true, antigravity_auth: 'google-sign-in' });
    });
    await saveAntigravityAuthSetting('google-sign-in');
    expect(clearConfigCache).toHaveBeenCalledTimes(1);
  });
});
