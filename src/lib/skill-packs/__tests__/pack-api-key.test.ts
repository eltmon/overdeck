/**
 * PAN-7837 D-7: a pack server's API key is stored once in config.yaml, added as a header only to the
 * declared URL, and never handed out. Runs against a real config file in a temp OVERDECK_HOME.
 */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-api-key-home-'));
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { clearConfigCache } from '../../config-yaml/load.js';
import type { PackMcpServer } from '../adapters.js';
import { packApiKeySlot, packApiKeyState, readPackApiKeys, savePackApiKey, withPackApiKey } from '../pack-api-key.js';

const CONFIG = join(overdeckHome, 'config.yaml');
const URL_V2 = 'https://stitch.googleapis.com/mcp/v2';
const server = (url: string): PackMcpServer => ({ type: 'http', url, headers: {} });

beforeEach(() => {
  vi.stubEnv('STITCH_API_KEY', '');
  mkdirSync(overdeckHome, { recursive: true });
  writeFileSync(CONFIG, '# my comment\napi_keys:\n  xai: other-key\n', { mode: 0o644 });
  clearConfigCache();
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('withPackApiKey', () => {
  it('adds the header to the declared URL and does not change its input', () => {
    const servers = { stitch: server(URL_V2) };
    expect(withPackApiKey('stitch', servers, { stitch: ' test-key ' })).toEqual({
      servers: { stitch: { type: 'http', url: URL_V2, headers: { 'X-Goog-Api-Key': 'test-key' } } },
      missing: [],
    });
    expect(servers.stitch.headers).toEqual({});
  });

  it('leaves the server out and names it when no key is saved', () => {
    for (const keys of [{}, { stitch: undefined }, { stitch: '  ' }]) {
      expect(withPackApiKey('stitch', { stitch: server(URL_V2) }, keys)).toEqual({ servers: {}, missing: ['stitch'] });
    }
  });

  it('never sends the key to another URL, server or pack', () => {
    const elsewhere = { stitch: server('https://stitch.googleapis.com.example/mcp/v2'), other: server(URL_V2) };
    expect(withPackApiKey('stitch', elsewhere, { stitch: 'test-key' })).toEqual({ servers: elsewhere, missing: [] });
    const motion = { stitch: server(URL_V2) };
    expect(withPackApiKey('motion', motion, { stitch: 'test-key' })).toEqual({ servers: motion, missing: [] });
  });
});

describe('packApiKeySlot', () => {
  it('knows which packs need a key', () => {
    expect(packApiKeySlot('stitch')).toMatchObject({ slot: 'stitch', header: 'X-Goog-Api-Key' });
    for (const id of ['motion', 'remotion', 'no-such-pack', 'constructor']) expect(packApiKeySlot(id), id).toBeNull();
  });
});

describe('savePackApiKey', () => {
  it('saves, replaces and deletes the key and keeps the rest of the file', async () => {
    expect(await packApiKeyState('stitch')).toMatchObject({ saved: false });
    expect(await savePackApiKey('stitch', ' first-key ')).toMatchObject({ saved: true });
    expect(await readPackApiKeys()).toEqual({ stitch: 'first-key' });
    expect(statSync(CONFIG).mode & 0o777).toBe(0o600);

    await savePackApiKey('stitch', 'second-key');
    expect(await readPackApiKeys()).toEqual({ stitch: 'second-key' });

    expect(await savePackApiKey('stitch', '')).toMatchObject({ saved: false });
    expect(readFileSync(CONFIG, 'utf8')).toBe('# my comment\napi_keys:\n  xai: other-key\n');
  });

  it('creates the config when there is none, and deletes nothing then', async () => {
    rmSync(CONFIG);
    clearConfigCache();
    expect(await savePackApiKey('stitch', '')).toMatchObject({ saved: false });
    expect(await savePackApiKey('stitch', 'test-key')).toMatchObject({ saved: true });
    expect(readFileSync(CONFIG, 'utf8')).toContain('stitch: test-key');
  });

  it('refuses a key that would break the header, and a pack without a key', async () => {
    for (const key of ['two words', 'line\nbreak', 'x'.repeat(513)]) {
      await expect(savePackApiKey('stitch', key)).rejects.toMatchObject({ code: 'bad-key' });
    }
    await expect(savePackApiKey('motion', 'test-key')).rejects.toMatchObject({ code: 'no-key-slot' });
    expect(readFileSync(CONFIG, 'utf8')).not.toContain('stitch');
  });

  it('returns the label and the page to get a key, never the key', async () => {
    const state = await savePackApiKey('stitch', 'test-key');
    expect(state).toEqual({ label: 'Stitch API key (under API Keys in your Stitch settings)', getKeyUrl: 'https://stitch.withgoogle.com', saved: true });
  });

  it('uses STITCH_API_KEY when the config holds no key', async () => {
    vi.stubEnv('STITCH_API_KEY', 'env-key');
    clearConfigCache();
    expect(await readPackApiKeys()).toEqual({ stitch: 'env-key' });
    await savePackApiKey('stitch', 'saved-key');
    expect(await readPackApiKeys()).toEqual({ stitch: 'saved-key' });
  });
});
