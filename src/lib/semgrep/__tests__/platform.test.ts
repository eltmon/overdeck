import { describe, expect, it } from 'vitest';

import { mergeConfigs, type YamlConfig } from '../../config-yaml.js';
import {
  DEFAULT_SEMGREP_APP_URL,
  loadSemgrepPlatformContext,
  resolveSemgrepAppUrl,
  resolveSemgrepToken,
} from '../platform.js';

function missingFile(): Promise<string> {
  return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
}

function load(text: string, env: NodeJS.ProcessEnv = {}) {
  return loadSemgrepPlatformContext({
    configPath: '/not-read-from-disk/config.yaml',
    env,
    readFile: async () => text,
  });
}

describe('Semgrep Platform context (PAN-4593)', () => {
  it('uses Local defaults for a missing config file and reads one snapshot', async () => {
    let reads = 0;
    const context = await loadSemgrepPlatformContext({
      configPath: '/missing/config.yaml',
      env: {},
      readFile: async () => {
        reads += 1;
        return missingFile();
      },
    });

    expect(reads).toBe(1);
    expect(context.semgrep.tier).toBe('local');
    expect(context.token).toBeUndefined();
    expect(context.tokenSource).toBe('none');
    expect(context.tokenConfigured).toBe(false);
    expect(context.appUrl).toBe(DEFAULT_SEMGREP_APP_URL);
  });

  it('loads the Platform tier from the same document as the token', async () => {
    const context = await load('security:\n  semgrep:\n    tier: platform\napi_keys:\n  semgrep: file-token\n');
    expect(context.semgrep.tier).toBe('platform');
    expect(context.token).toBe('file-token');
    expect(context.tokenSource).toBe('config');
    expect(context.tokenConfigured).toBe(true);
  });

  it('rejects an invalid tier with its exact config path', async () => {
    await expect(load('security:\n  semgrep:\n    tier: cloud\n')).rejects.toThrow(
      'config.yaml: security.semgrep.tier must be one of local, platform (got: cloud)',
    );
  });

  it('keeps a literal config token ahead of SEMGREP_APP_TOKEN', () => {
    expect(resolveSemgrepToken('file-token', { SEMGREP_APP_TOKEN: 'fallback-token' })).toEqual({
      token: 'file-token',
      tokenSource: 'config',
      tokenConfigured: true,
    });
  });

  it('resolves whole config references ahead of SEMGREP_APP_TOKEN', () => {
    expect(resolveSemgrepToken('${MY_SEMGREP_TOKEN}', {
      MY_SEMGREP_TOKEN: 'referenced-token',
      SEMGREP_APP_TOKEN: 'fallback-token',
    })).toEqual({ token: 'referenced-token', tokenSource: 'config', tokenConfigured: true });
  });

  it('does not bypass an unresolved configured reference with the fallback', () => {
    expect(resolveSemgrepToken('$MY_SEMGREP_TOKEN', { SEMGREP_APP_TOKEN: 'fallback-token' })).toEqual({
      token: undefined,
      tokenSource: 'none',
      tokenConfigured: false,
    });
  });

  it('uses SEMGREP_APP_TOKEN only when the config key is absent', () => {
    expect(resolveSemgrepToken(undefined, { SEMGREP_APP_TOKEN: 'fallback-token' })).toEqual({
      token: 'fallback-token',
      tokenSource: 'environment',
      tokenConfigured: true,
    });
  });

  it('rejects non-string file values instead of treating them as absent', () => {
    expect(() => resolveSemgrepToken(123, { SEMGREP_APP_TOKEN: 'fallback-token' })).toThrow(
      'config.yaml: api_keys.semgrep must be a string or environment reference',
    );
  });

  it('reports YAML syntax errors without echoing nearby secret text', async () => {
    const secret = 'do-not-leak-this-token';
    let message = '';
    try {
      await load(`api_keys:\n  semgrep: ${secret}\ninvalid: [\n`);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^~\/\.overdeck\/config\.yaml has a YAML syntax error: /);
    expect(message).not.toContain(secret);
  });

  it('uses Semgrep app URL precedence', () => {
    expect(resolveSemgrepAppUrl({ SEMGREP_APP_URL: 'https://app.example', SEMGREP_URL: 'https://legacy.example' }))
      .toBe('https://app.example');
    expect(resolveSemgrepAppUrl({ SEMGREP_URL: 'https://legacy.example' })).toBe('https://legacy.example');
    expect(resolveSemgrepAppUrl({})).toBe(DEFAULT_SEMGREP_APP_URL);
  });

  it('keeps the Semgrep key out of generic normalized config and provider enablement', () => {
    const raw = { api_keys: { semgrep: 'file-token' } } as unknown as YamlConfig;
    const { config } = mergeConfigs(raw);
    expect(config.apiKeys).not.toHaveProperty('semgrep');
    expect(config.enabledProviders).toEqual(new Set(['anthropic']));
  });
});
