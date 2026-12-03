/**
 * PAN-5838 WI-3: `[remote.sprites]` in config.toml loads with its values, and
 * each invalid value fails the load with its stated message.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

async function loadWith(toml: string) {
  const configPath = join(tempDir, 'config.toml');
  writeFileSync(configPath, toml);
  vi.resetModules();
  vi.doMock('../paths.js', () => ({ CONFIG_FILE: configPath }));
  vi.doMock('../config-yaml.js', () => ({ loadConfigSync: () => ({ config: {}, migration: null }) }));
  const { loadConfigSync } = await import('../config.js');
  return () => loadConfigSync();
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'pan-5838-config-'));
});

afterEach(() => {
  vi.doUnmock('../paths.js');
  vi.doUnmock('../config-yaml.js');
  rmSync(tempDir, { recursive: true, force: true });
});

describe('[remote.sprites] (PAN-5838)', () => {
  it('loads a valid block with its values', async () => {
    const load = await loadWith(
      '[remote]\nenabled = true\n\n[remote.sprites]\norg = "acme"\napi_token_env = "MY_SPRITES"\nmachine_idle_minutes = 0\napi_url = "https://api.sprites.dev"\n',
    );
    expect(load().remote?.sprites).toEqual({
      org: 'acme',
      api_token_env: 'MY_SPRITES',
      machine_idle_minutes: 0,
      api_url: 'https://api.sprites.dev',
    });
  });

  it('loads a config with no sprites block', async () => {
    const load = await loadWith('[remote]\nenabled = true\n');
    expect(load().remote?.sprites).toBeUndefined();
  });

  it.each([
    ['machine_idle_minutes = -1', 'remote.sprites.machine_idle_minutes must be a non-negative number'],
    ['machine_idle_minutes = "30"', 'remote.sprites.machine_idle_minutes must be a non-negative number'],
    ['api_url = "http://x"', 'remote.sprites.api_url must be an https:// URL'],
    ['api_url = "https://"', 'remote.sprites.api_url must be an https:// URL'],
    ['org = ""', 'remote.sprites.org must be a non-empty string'],
    ['api_token_env = ""', 'remote.sprites.api_token_env must be a non-empty string'],
  ])('rejects %s', async (line, message) => {
    const load = await loadWith(`[remote]\nenabled = true\n\n[remote.sprites]\n${line}\n`);
    expect(load).toThrow(message);
  });
});
