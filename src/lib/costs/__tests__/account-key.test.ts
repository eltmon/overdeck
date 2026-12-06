import { describe, expect, it } from 'vitest';
import { ACCOUNT_KEYS, accountKeyFromEnv, isPlanAccountKey } from '../account-key.js';

describe('accountKeyFromEnv', () => {
  it('maps the CLIProxy base URL to the pool keys by provider', () => {
    const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' };
    expect(accountKeyFromEnv(env, 'anthropic')).toBe('claude:pool');
    expect(accountKeyFromEnv(env, 'openai')).toBe('codex:pool');
    expect(accountKeyFromEnv(env, 'google')).toBe('api');
  });

  it('accepts localhost for the CLIProxy base URL', () => {
    expect(accountKeyFromEnv({ ANTHROPIC_BASE_URL: 'http://localhost:8317/' }, 'anthropic')).toBe('claude:pool');
  });

  it('returns unknown for any other base URL, even with an API key', () => {
    expect(accountKeyFromEnv({ ANTHROPIC_BASE_URL: 'https://api.example.com' }, 'anthropic')).toBe('unknown');
    expect(
      accountKeyFromEnv({ ANTHROPIC_BASE_URL: 'https://api.example.com', ANTHROPIC_API_KEY: 'k' }, 'anthropic'),
    ).toBe('unknown');
    expect(accountKeyFromEnv({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' }, 'anthropic')).toBe('unknown');
  });

  it('returns api when only ANTHROPIC_API_KEY is set', () => {
    expect(accountKeyFromEnv({ ANTHROPIC_API_KEY: 'k' }, 'anthropic')).toBe('api');
  });

  it('returns claude:native with no ANTHROPIC_* env and provider anthropic', () => {
    expect(accountKeyFromEnv({}, 'anthropic')).toBe('claude:native');
    expect(accountKeyFromEnv({ ANTHROPIC_API_KEY: '' }, 'anthropic')).toBe('claude:native');
  });

  it('returns unknown with no ANTHROPIC_* env and another provider', () => {
    expect(accountKeyFromEnv({}, 'custom')).toBe('unknown');
  });
});

describe('isPlanAccountKey', () => {
  it('is true exactly for the four claude:* and codex:* keys', () => {
    const plan = ACCOUNT_KEYS.filter((key) => isPlanAccountKey(key));
    expect(plan).toEqual(['claude:native', 'claude:pool', 'codex:native', 'codex:pool']);
    expect(isPlanAccountKey('api')).toBe(false);
    expect(isPlanAccountKey('unknown')).toBe(false);
    expect(isPlanAccountKey(null)).toBe(false);
    expect(isPlanAccountKey(undefined)).toBe(false);
  });
});
