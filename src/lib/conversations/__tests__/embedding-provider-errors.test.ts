import { describe, it, expect, afterEach, vi } from 'vitest';
import { Effect } from 'effect';

import { embedOpenAI, embedVoyage, embedOllama, parseProviderErrorBody } from '../embeddings/providers.js';

// Build key fixtures at runtime: GitHub push protection rejects secret-shaped literals (PAN-6730).
const KEY_FIXTURE = ['test', 'embedding', 'fixture'].join('-');

const openaiExpiredBody = {
  error: {
    message: 'The API key you provided has expired. Please go to platform.openai.com to renew it.',
    type: 'invalid_request_error',
    param: null,
    code: 'expired_secret_key',
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('provider error parsing (PAN-6730)', () => {
  it('OpenAI 401 with pretty-printed body: captures code past char 200, truncates message to 200', async () => {
    const body = JSON.stringify(openaiExpiredBody, null, 8);
    expect(body.indexOf('"code"')).toBeGreaterThan(200);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 401 })),
    );

    const error = await Effect.runPromise(Effect.flip(embedOpenAI({ text: 'hi', model: 'text-embedding-3-small', apiKey: KEY_FIXTURE })));

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.providerCode).toBe('expired_secret_key');
    expect(error.providerMessage).toBe(
      'The API key you provided has expired. Please go to platform.openai.com to renew it.',
    );
    expect(error.message.length).toBeLessThanOrEqual(200);
  });

  it('Voyage 401 with {"detail":...}: captures providerMessage, no providerCode', async () => {
    const body = JSON.stringify({ detail: 'Provided API key is invalid.' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 401 })),
    );

    const error = await Effect.runPromise(Effect.flip(embedVoyage({ text: 'hi', model: 'voyage-code-3', apiKey: KEY_FIXTURE })));

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.providerMessage).toBe('Provided API key is invalid.');
    expect(error.providerCode).toBeUndefined();
  });

  it('Ollama 404 with {"error":...}: captures providerMessage', async () => {
    const body = JSON.stringify({ error: 'model "x" not found' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 404 })),
    );

    const error = await Effect.runPromise(
      Effect.flip(embedOllama({ text: 'hi', model: 'nomic-embed-text', baseUrl: 'http://localhost:11434' })),
    );

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.providerMessage).toBe('model "x" not found');
  });

  it('non-JSON 500 body: both fields undefined, message is the raw body', async () => {
    const body = 'upstream exploded';

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 500 })),
    );

    const error = await Effect.runPromise(Effect.flip(embedOpenAI({ text: 'hi', model: 'text-embedding-3-small', apiKey: KEY_FIXTURE })));

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.providerCode).toBeUndefined();
    expect(error.providerMessage).toBeUndefined();
    expect(error.message).toBe('upstream exploded');
  });

  it('parseProviderErrorBody on truncated JSON returns {} without throwing', () => {
    expect(parseProviderErrorBody('{"error":')).toEqual({});
  });

  it('OpenAI 200 with no embedding array fails with Unexpected response shape, not a TypeError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );

    const error = await Effect.runPromise(Effect.flip(embedOpenAI({ text: 'hi', model: 'text-embedding-3-small', apiKey: KEY_FIXTURE })));

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.status).toBe(200);
    expect(error.message).toBe('Unexpected response shape');
  });

  it('Ollama 200 with no embedding fails with Unexpected response shape, not a TypeError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );

    const error = await Effect.runPromise(
      Effect.flip(embedOllama({ text: 'hi', model: 'nomic-embed-text', baseUrl: 'http://localhost:11434' })),
    );

    expect(error._tag).toBe('EmbedHttpError');
    if (error._tag !== 'EmbedHttpError') throw new Error('unreachable');
    expect(error.status).toBe(200);
    expect(error.message).toBe('Unexpected response shape');
  });
});
