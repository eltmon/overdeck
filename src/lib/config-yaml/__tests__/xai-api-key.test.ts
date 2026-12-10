/**
 * PAN-6367: xai is a configurable provider. Its key reaches apiKeys.xai from
 * models.providers.xai, from legacy api_keys.xai (even with the toggle off),
 * and through a whole $VAR reference.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeConfigs } from '../../config-yaml.js';

afterEach(() => {
  vi.unstubAllEnvs();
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
});
