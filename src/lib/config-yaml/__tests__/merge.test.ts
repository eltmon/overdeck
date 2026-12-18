import { describe, expect, it } from 'vitest';

import { PROVIDERS } from '../../providers.js';
import { mergeConfigs } from '../merge.js';

describe('ACP config merge', () => {
  it('defaults permission mode to auto when the ACP block is absent', () => {
    expect(mergeConfigs().config.acp).toEqual({ permissionMode: 'auto' });
  });

  it('merges Kimi binary overrides without dropping ACP defaults', () => {
    const { config } = mergeConfigs({
      acp: {
        kimi: {
          binaryPath: '/opt/kimi/bin/kimi',
        },
      },
    });

    expect(config.acp).toEqual({
      permissionMode: 'auto',
      kimi: {
        binaryPath: '/opt/kimi/bin/kimi',
      },
    });
  });

  it('accepts ACP as Kimi provider harness without changing the built-in default', () => {
    const { config } = mergeConfigs({
      models: {
        providers: {
          kimi: {
            enabled: true,
            harness: 'acp',
          },
        },
      },
      acp: {
        permissionMode: 'auto',
      },
    });

    expect(config.providerHarnesses.kimi).toBe('acp');
    expect(config.acp.permissionMode).toBe('auto');
    expect(PROVIDERS.kimi.defaultHarness).toBe('kimi-code');
  });
});

describe('Ollama config merge', () => {
  it('defaults to the local endpoint and a 64K context window when the block is absent', () => {
    expect(mergeConfigs().config.ollama).toEqual({
      baseUrl: 'http://localhost:11434',
      contextLength: 65_536,
    });
  });

  it('overrides the default endpoint and strips a trailing slash', () => {
    const { config } = mergeConfigs({ ollama: { base_url: 'http://127.0.0.1:11500/' } });

    expect(config.ollama).toEqual({ baseUrl: 'http://127.0.0.1:11500', contextLength: 65_536 });
  });

  it('lets the higher-precedence layer override one field without dropping the other', () => {
    const { config } = mergeConfigs(
      { ollama: { context_length: 32_768 } },
      { ollama: { base_url: 'http://127.0.0.1:11500', context_length: 131_072 } },
    );

    expect(config.ollama).toEqual({ baseUrl: 'http://127.0.0.1:11500', contextLength: 32_768 });
  });

  it('fills in Ollama default port when the base URL names none', () => {
    const { config } = mergeConfigs({ ollama: { base_url: 'http://localhost' } });

    expect(config.ollama.baseUrl).toBe('http://localhost:11434');
  });

  it('refuses a non-localhost base URL at config load', () => {
    expect(() => mergeConfigs({ ollama: { base_url: 'https://ollama.example.com' } })).toThrow(
      /ollama\.base_url must be a localhost address/,
    );
  });

  it('refuses a context length that is not a usable integer', () => {
    expect(() => mergeConfigs({ ollama: { context_length: 1_024 } })).toThrow(/ollama\.context_length/);
    expect(() => mergeConfigs({ ollama: { context_length: 65_536.5 } })).toThrow(/ollama\.context_length/);
  });
});

describe('context config merge', () => {
  it('defaults auto-sync to on', () => {
    expect(mergeConfigs().config.context.autoSync).toBe(true);
  });

  it('honors auto_sync: false', () => {
    expect(mergeConfigs({ context: { auto_sync: false } }).config.context.autoSync).toBe(false);
  });

  it('keeps rules and auto_sync from the same config', () => {
    const { config } = mergeConfigs({ context: { auto_sync: false, rules: { 'ste-writing': false } } });

    expect(config.context).toEqual({ rules: { 'ste-writing': false }, autoSync: false });
  });

  it('keeps an earlier auto_sync: false when a later config sets only rules', () => {
    const { config } = mergeConfigs(
      { context: { rules: { 'ste-writing': false } } },
      { context: { auto_sync: false } },
    );

    expect(config.context).toEqual({ rules: { 'ste-writing': false }, autoSync: false });
  });
});

describe('antigravity auth setting merge (PAN-6434)', () => {
  it.each(['google-sign-in', 'api-key', 'agent-platform'] as const)('reads antigravity_auth %s', (value) => {
    const { config } = mergeConfigs({
      models: { providers: { google: { enabled: true, antigravity_auth: value } } },
    });

    expect(config.antigravityAuth).toBe(value);
  });

  it('leaves antigravityAuth undefined when the key is absent', () => {
    expect(mergeConfigs({ models: { providers: { google: { enabled: true } } } }).config.antigravityAuth).toBeUndefined();
    expect(mergeConfigs({ models: { providers: { google: true } } }).config.antigravityAuth).toBeUndefined();
    expect(mergeConfigs().config.antigravityAuth).toBeUndefined();
  });

  it('reads antigravity_auth when the Google provider is disabled', () => {
    const { config } = mergeConfigs({
      models: { providers: { google: { enabled: false, antigravity_auth: 'api-key' } } },
    });

    expect(config.antigravityAuth).toBe('api-key');
    expect(config.enabledProviders.has('google')).toBe(false);
  });

  it('throws on an unknown antigravity_auth value', () => {
    expect(() => mergeConfigs({
      // @ts-expect-error deliberately invalid value from a hand-edited config.yaml
      models: { providers: { google: { enabled: true, antigravity_auth: 'oauth' } } },
    })).toThrow('config.yaml: models.providers.google.antigravity_auth must be google-sign-in, api-key or agent-platform');
  });
});
