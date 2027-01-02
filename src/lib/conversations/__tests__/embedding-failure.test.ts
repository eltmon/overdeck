import { describe, it, expect } from 'vitest';

import { describeEmbeddingFailure } from '../embeddings/failure.js';
import { EmbedHttpError } from '../embeddings/providers.js';
import { ConfigError } from '../../errors.js';

const KEY_FIXTURE = ['test', 'embedding', 'fixture'].join('-');

describe('describeEmbeddingFailure (PAN-6730 decision table)', () => {
  it('row 1: non-embedding errors return null', () => {
    expect(describeEmbeddingFailure(new Error('db locked'), 'openai')).toBeNull();
    expect(describeEmbeddingFailure('x', 'openai')).toBeNull();
  });

  it('row 2: ConfigError, openai → missing-key', () => {
    const d = describeEmbeddingFailure(new ConfigError({ message: 'OPENAI_API_KEY is not set' }), 'openai');
    expect(d).toEqual({
      kind: 'missing-key',
      provider: 'openai',
      reason: 'no OpenAI API key is configured',
      fix: 'add one in Settings → Providers → OpenAI or set OPENAI_API_KEY',
    });
  });

  it('row 3: ConfigError, voyage → missing-key', () => {
    const d = describeEmbeddingFailure(new ConfigError({ message: 'VOYAGE_API_KEY is not set' }), 'voyage');
    expect(d).toEqual({
      kind: 'missing-key',
      provider: 'voyage',
      reason: 'no Voyage AI API key is configured',
      fix: 'set VOYAGE_API_KEY or api_keys.voyage in ~/.overdeck/config.yaml',
    });
  });

  it('row 4: ConfigError, ollama → config', () => {
    const d = describeEmbeddingFailure(new ConfigError({ message: 'Ollama baseUrl must be localhost' }), 'ollama');
    expect(d).toEqual({
      kind: 'config',
      provider: 'ollama',
      reason: 'the Ollama address must be on localhost',
      fix: 'set OLLAMA_BASE_URL to a localhost address',
    });
  });

  it('row 5: EmbedHttpError status 0, ollama → unreachable (ollama serve)', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'ollama', status: 0, message: 'Fetch failed' }), 'ollama');
    expect(d).toEqual({ kind: 'unreachable', provider: 'ollama', reason: 'could not reach Ollama', fix: 'start it in Settings → Providers → Ollama' });
  });

  it('row 6: EmbedHttpError status 0, openai → unreachable (network)', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'openai', status: 0, message: 'Fetch failed' }), 'openai');
    expect(d).toEqual({
      kind: 'unreachable',
      provider: 'openai',
      reason: 'could not reach the OpenAI API',
      fix: 'check the network connection and try again',
    });
  });

  it('row 7: providerCode expired_secret_key → expired-key', () => {
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 401, message: 'x', providerCode: 'expired_secret_key' }),
      'openai',
    );
    expect(d).toEqual({
      kind: 'expired-key',
      provider: 'openai',
      reason: 'the OpenAI API key has expired',
      fix: 'replace it in Settings → Providers → OpenAI',
    });
  });

  it('row 7: status 401 with /expired/i in providerMessage → expired-key', () => {
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'voyage', status: 401, message: 'x', providerMessage: 'This key has Expired.' }),
      'voyage',
    );
    expect(d?.kind).toBe('expired-key');
    expect(d?.reason).toBe('the Voyage AI API key has expired');
    expect(d?.fix).toBe('replace VOYAGE_API_KEY or api_keys.voyage in ~/.overdeck/config.yaml');
  });

  it('row 8: status 401 without expired text → rejected-key', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'openai', status: 401, message: 'nope' }), 'openai');
    expect(d).toEqual({
      kind: 'rejected-key',
      provider: 'openai',
      reason: 'the OpenAI API rejected the API key (HTTP 401)',
      fix: 'replace it in Settings → Providers → OpenAI',
    });
  });

  it('row 8: status 403 → rejected-key', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'ollama', status: 403, message: 'nope' }), 'ollama');
    expect(d).toEqual({
      kind: 'rejected-key',
      provider: 'ollama',
      reason: 'the Ollama API rejected the API key (HTTP 403)',
      fix: "check the Ollama server's authentication settings",
    });
  });

  it('row 8: providerCode invalid_api_key → rejected-key', () => {
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 400, message: 'nope', providerCode: 'invalid_api_key' }),
      'openai',
    );
    expect(d?.kind).toBe('rejected-key');
    expect(d?.reason).toBe('the OpenAI API rejected the API key (HTTP 400)');
  });

  it('row 9: providerCode insufficient_quota → quota', () => {
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 429, message: 'x', providerCode: 'insufficient_quota' }),
      'openai',
    );
    expect(d).toEqual({
      kind: 'quota',
      provider: 'openai',
      reason: 'the OpenAI account has no credits or quota left',
      fix: 'add credits at https://platform.openai.com/settings/organization/billing',
    });
  });

  it('row 9: status 402 → quota, non-openai fix', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'voyage', status: 402, message: 'x' }), 'voyage');
    expect(d).toEqual({
      kind: 'quota',
      provider: 'voyage',
      reason: 'the Voyage AI account has no credits or quota left',
      fix: "check the account's billing",
    });
  });

  it('row 10: status 429 (no quota code) → rate-limited', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'openai', status: 429, message: 'x' }), 'openai');
    expect(d).toEqual({
      kind: 'rate-limited',
      provider: 'openai',
      reason: 'the OpenAI API is rate-limiting requests',
      fix: 'wait a minute and try again',
    });
  });

  it('row 11: 2xx status → bad-response', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'ollama', status: 200, message: 'Unexpected response shape' }), 'ollama');
    expect(d).toEqual({
      kind: 'bad-response',
      provider: 'ollama',
      reason: 'the Ollama API returned a response Overdeck could not read',
      fix: 'try again later',
    });
  });

  it('row 12: other status without providerMessage → provider-error, no detail suffix', () => {
    const d = describeEmbeddingFailure(new EmbedHttpError({ provider: 'openai', status: 500, message: 'oops' }), 'openai');
    expect(d).toEqual({
      kind: 'provider-error',
      provider: 'openai',
      reason: 'the OpenAI API returned HTTP 500',
      fix: 'try again later',
    });
  });

  it('row 12: other status with providerMessage → detail appended, cut to 160 chars', () => {
    const longMessage = 'x'.repeat(300);
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 500, message: 'oops', providerMessage: longMessage }),
      'openai',
    );
    expect(d?.kind).toBe('provider-error');
    const expectedDetail = `: ${longMessage.slice(0, 160)}`;
    expect(d?.reason).toBe(`the OpenAI API returned HTTP 500${expectedDetail}`);
    expect(d?.reason.length).toBe(`the OpenAI API returned HTTP 500: `.length + 160);
  });

  it('PAN-6733: a settingsUrl is inserted only into an OpenAI Settings fix, never into a Voyage one', () => {
    const settingsUrl = 'http://127.0.0.1:3011/settings#provider-openai';

    const openaiExpired = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 401, message: 'x', providerCode: 'expired_secret_key' }),
      'openai',
      settingsUrl,
    );
    expect(openaiExpired?.fix).toBe(`replace it in Settings → Providers → OpenAI (${settingsUrl})`);

    const openaiMissingKey = describeEmbeddingFailure(new ConfigError({ message: 'OPENAI_API_KEY is not set' }), 'openai', settingsUrl);
    expect(openaiMissingKey?.fix).toBe(`add one in Settings → Providers → OpenAI (${settingsUrl}) or set OPENAI_API_KEY`);

    const voyageExpired = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'voyage', status: 401, message: 'x', providerMessage: 'This key has Expired.' }),
      'voyage',
      settingsUrl,
    );
    expect(voyageExpired?.fix).toBe('replace VOYAGE_API_KEY or api_keys.voyage in ~/.overdeck/config.yaml');
  });

  it('NFR-1: a 401 whose providerMessage contains the key fixture never leaks it in reason or fix', () => {
    const d = describeEmbeddingFailure(
      new EmbedHttpError({ provider: 'openai', status: 401, message: 'nope', providerMessage: `key ${KEY_FIXTURE} rejected` }),
      'openai',
    );
    expect(d?.reason).not.toContain(KEY_FIXTURE);
    expect(d?.fix).not.toContain(KEY_FIXTURE);
  });
});
