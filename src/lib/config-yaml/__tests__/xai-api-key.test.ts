/**
 * PAN-6367: xai is a configurable provider. Its key reaches apiKeys.xai from
 * models.providers.xai, from legacy api_keys.xai (even with the toggle off),
 * through a whole $VAR reference, and from XAI_API_KEY when no file sets it.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// GLOBAL_CONFIG_PATH is fixed at module load, so the clean home must exist before any import.
const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-api-key-home-'));
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { clearConfigCache, loadConfigSync, mergeConfigs } from '../../config-yaml.js';

const configPath = join(overdeckHome, 'config.yaml');

beforeEach(() => {
  rmSync(configPath, { force: true });
  clearConfigCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigCache();
});

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('xai provider key (PAN-6367)', () => {
  it('enables xai and reads its key from models.providers.xai', () => {
    const { config } = mergeConfigs({ models: { providers: { xai: { enabled: true, api_key: 'xai-test-key' } } } });
    expect(config.enabledProviders.has('xai')).toBe(true);
    expect(config.apiKeys.xai).toBe('xai-test-key');
  });

  it('keeps the legacy key when the xai toggle is off', () => {
    const { config } = mergeConfigs({ models: { providers: { xai: false } }, api_keys: { xai: 'xai-test-key' } });
    expect(config.apiKeys.xai).toBe('xai-test-key');
    expect(config.enabledProviders.has('xai')).toBe(false);
  });

  it('sets the xai default harness', () => {
    const { config } = mergeConfigs({ models: { providers: { xai: { enabled: true, harness: 'pi' } } } });
    expect(config.providerHarnesses.xai).toBe('pi');
  });

  it('resolves a whole $VAR reference from the environment', () => {
    vi.stubEnv('PAN6367_XAI', 'xai-from-ref');
    const { config } = mergeConfigs({ api_keys: { xai: '$PAN6367_XAI' } });
    expect(config.apiKeys.xai).toBe('xai-from-ref');
  });

  it('falls back to XAI_API_KEY when no config.yaml sets the key', () => {
    vi.stubEnv('XAI_API_KEY', 'xai-env-key');
    const { config } = loadConfigSync();
    expect(config.apiKeys.xai).toBe('xai-env-key');
    expect(config.enabledProviders.has('xai')).toBe(true);
  });

  it('prefers the config.yaml key over XAI_API_KEY', () => {
    writeFileSync(configPath, 'api_keys:\n  xai: xai-file-key\n', 'utf8');
    vi.stubEnv('XAI_API_KEY', 'xai-env-key');
    const { config } = loadConfigSync();
    expect(config.apiKeys.xai).toBe('xai-file-key');
  });
});
