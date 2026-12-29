import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  getExtractionProvider,
  registerExtractionProvider,
  resolveExtractionProvider,
  resolveExtractionProviderSelection,
  isExtractionProviderAuthError,
  type ExtractionProvider,
  type ExtractionProviderOptions,
  type ExtractionProviderResult,
} from '../../../src/lib/memory/providers/index.js';
import { CliproxyExtractionProvider } from '../../../src/lib/memory/providers/cliproxy.js';
import { AnthropicExtractionProvider } from '../../../src/lib/memory/providers/anthropic.js';

interface ExtractedPayload {
  summary: string;
}

const STUB_CLIENT_KEY = ['memory', 'client', 'key'].join('-');
const stubReadKey = async (): Promise<string> => STUB_CLIENT_KEY;

class StubExtractionProvider implements ExtractionProvider {
  readonly name = 'stub';
  readonly defaultModel = 'stub-model';

  async extract<T>(
    _prompt: string,
    _jsonSchema: unknown,
    options: ExtractionProviderOptions = {},
  ): Promise<ExtractionProviderResult<T>> {
    return {
      data: { summary: 'ok' } as T,
      usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0 },
      cost: { usd: 0 },
      model: options.model ?? this.defaultModel,
      provider: this.name,
      requestId: 'stub-request',
    };
  }
}

describe('memory extraction providers', () => {
  afterEach(() => {
    delete process.env.OVERDECK_MEMORY_PROVIDER;
    delete process.env.OVERDECK_MEMORY_MODEL;
    vi.restoreAllMocks();
  });

  it('round-trips a stub provider through the registry', async () => {
    registerExtractionProvider(new StubExtractionProvider());

    const provider = getExtractionProvider('stub');
    const result = await provider.extract<ExtractedPayload>('summarize', { type: 'object' });

    expect(result).toMatchObject({
      data: { summary: 'ok' },
      model: 'stub-model',
      provider: 'stub',
      requestId: 'stub-request',
    });
  });

  it('lets memory provider env vars override settings', async () => {
    registerExtractionProvider(new StubExtractionProvider());
    process.env.OVERDECK_MEMORY_PROVIDER = 'stub';
    process.env.OVERDECK_MEMORY_MODEL = 'stub-env-model';

    const selection = await resolveExtractionProviderSelection({
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
    });
    const resolved = await resolveExtractionProvider({ provider: 'anthropic' });

    expect(selection).toEqual({
      provider: 'stub',
      model: 'stub-env-model',
      fallbackChain: [],
      source: 'env',
    });
    expect(resolved.provider.name).toBe('stub');
    expect(resolved.model).toBe('stub-env-model');
  });

  // PAN-5124: the built-in extraction default is Haiku 5.5.
  it('defaults extraction to Anthropic Haiku 5.5 with no env and no settings', async () => {
    expect(new AnthropicExtractionProvider().defaultModel).toBe('claude-haiku-5-5');

    const selection = await resolveExtractionProviderSelection({});
    expect(selection).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', source: 'default' });
  });

  it('routes cliproxy extraction through the local Anthropic-compatible messages endpoint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      id: 'msg-1',
      content: [{ type: 'text', text: '{"summary":"cliproxy ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }), { status: 200 }));
    const provider = new CliproxyExtractionProvider('http://127.0.0.1:8317', fetchFn as typeof fetch, stubReadKey);

    const result = await provider.extract<ExtractedPayload>('summarize', { type: 'object' });

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][0]).toBe('http://127.0.0.1:8317/v1/messages');
    expect((fetchFn.mock.calls[0][1]!.headers as Record<string, string>)['x-api-key']).toBe(STUB_CLIENT_KEY);
    expect(result).toMatchObject({
      data: { summary: 'cliproxy ok' },
      model: 'gpt-4.1-nano',
      provider: 'cliproxy',
      usage: { input: 10, output: 4 },
    });
    expect(result.cost.usd).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
  });

  // PAN-4327: Sonnet 5+, Opus 4.7+ and Fable 400 on non-default temperature.
  it('omits temperature for a sampling-restricted model via cliproxy', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      id: 'msg-1',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }), { status: 200 }));
    const provider = new CliproxyExtractionProvider('http://127.0.0.1:8317', fetchFn as typeof fetch, stubReadKey);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-sonnet-5-5' });

    const body = JSON.parse(fetchFn.mock.calls[0][1]!.body as string);
    expect(body).not.toHaveProperty('temperature');
  });

  it('keeps sending temperature for a model that accepts it via cliproxy', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      id: 'msg-1',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }), { status: 200 }));
    const provider = new CliproxyExtractionProvider('http://127.0.0.1:8317', fetchFn as typeof fetch, stubReadKey);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'gpt-4.1-nano' });

    const body = JSON.parse(fetchFn.mock.calls[0][1]!.body as string);
    expect(body.temperature).toBe(0);
  });

  it('omits temperature for a sampling-restricted model via the Anthropic SDK', async () => {
    const create = vi.fn(async () => ({
      id: 'msg-2',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }));
    const provider = new AnthropicExtractionProvider({ messages: { create } } as never);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-sonnet-5-5' });

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
  });

  // PAN-7814: the API version of SDK 1 refuses temperature, for every model.
  it('sends no temperature for any model via the Anthropic SDK', async () => {
    const create = vi.fn(async () => ({
      id: 'msg-3',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }));
    const provider = new AnthropicExtractionProvider({ messages: { create } } as never);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-haiku-4-5', temperature: 0 });

    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
  });

  // The two cases below use the real SDK: every other case replaces it and would not see a wrong request.
  function realSdkProvider(response: () => Response) {
    const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => response());
    const client = new Anthropic({ apiKey: STUB_CLIENT_KEY, baseURL: 'http://anthropic.test', maxRetries: 0, fetch: fetchFn as typeof fetch });
    return { fetchFn, provider: new AnthropicExtractionProvider(client) };
  }

  it('sends a Bearer key, API version 2026-10-21 and no sampling parameters through the real SDK', async () => {
    const { fetchFn, provider } = realSdkProvider(() => new Response(JSON.stringify({
      id: 'msg-6',
      content: [{ type: 'text', text: '{"summary":"real sdk"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-haiku-4-5', temperature: 0 });

    expect(result.data).toEqual({ summary: 'real sdk' });
    expect(fetchFn).toHaveBeenCalledOnce();
    const headers = new Headers(fetchFn.mock.calls[0][1]!.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${STUB_CLIENT_KEY}`);
    expect(headers.get('anthropic-version')).toBe('2026-10-21');
    expect(headers.has('x-api-key')).toBe(false);
    const body = JSON.parse(fetchFn.mock.calls[0][1]!.body as string);
    expect(body.model).toBe('claude-haiku-4-5');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
  });

  it('turns a rejected key from the real SDK into ExtractionProviderAuthError with its text', async () => {
    const { provider } = realSdkProvider(() => new Response(JSON.stringify({
      type: 'error',
      error: { type: 'authentication_error', message: 'Invalid bearer token' },
    }), { status: 401, headers: { 'content-type': 'application/json' } }));

    await expect(provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-haiku-4-5' }))
      .rejects.toSatisfy((error: unknown) => isExtractionProviderAuthError(error) && error.message.includes('Invalid bearer token'));
  });

  // PAN-5124: Haiku 5.5 thinks by default and thinking counts toward max_tokens.
  it('sends output_config effort low for a model whose capability row lists low', async () => {
    const create = vi.fn(async () => ({
      id: 'msg-4',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }));
    const provider = new AnthropicExtractionProvider({ messages: { create } } as never);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-haiku-5-5' });

    expect(create.mock.calls[0][0]).toMatchObject({ output_config: { effort: 'low' }, max_tokens: 2048 });
  });

  it('sends no output_config for Haiku 4.5, which has no effort control', async () => {
    const create = vi.fn(async () => ({
      id: 'msg-5',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }));
    const provider = new AnthropicExtractionProvider({ messages: { create } } as never);

    await provider.extract<ExtractedPayload>('summarize', { type: 'object' }, { model: 'claude-haiku-4-5' });

    expect(create.mock.calls[0][0]).not.toHaveProperty('output_config');
  });

  // PAN-4370 WI-3: the anthropic provider must not throw the SDK's generic
  // "Could not resolve authentication method" when no client is injected and
  // the environment has no credentials — it should raise a typed, actionable
  // error before even constructing the SDK client.
  it('rejects with ExtractionProviderAuthError (mentioning ANTHROPIC_API_KEY) when no client is injected and credentials are missing, without constructing an SDK client', async () => {
    const provider = new AnthropicExtractionProvider(undefined, () => false);

    await expect(provider.extract<ExtractedPayload>('summarize', { type: 'object' })).rejects.toSatisfy((error: unknown) => {
      return isExtractionProviderAuthError(error) && error.message.includes('ANTHROPIC_API_KEY');
    });
  });

  it('rejects with ExtractionProviderAuthError when an injected client throws an Anthropic AuthenticationError, and an injected client with no env key still succeeds', async () => {
    const create = vi.fn(async () => {
      throw new Anthropic.AuthenticationError(401, {}, 'invalid x-api-key', new Headers());
    });
    const provider = new AnthropicExtractionProvider({ messages: { create } } as never);

    await expect(provider.extract<ExtractedPayload>('summarize', { type: 'object' })).rejects.toSatisfy((error: unknown) => isExtractionProviderAuthError(error));

    const okCreate = vi.fn(async () => ({
      id: 'msg-4',
      content: [{ type: 'text', text: '{"summary":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    }));
    const okProvider = new AnthropicExtractionProvider({ messages: { create: okCreate } } as never);

    const result = await okProvider.extract<ExtractedPayload>('summarize', { type: 'object' });
    expect(result.data).toEqual({ summary: 'ok' });
  });

  it('reports a missing CLIProxy client key as an auth error', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }));
    const provider = new CliproxyExtractionProvider(
      'http://127.0.0.1:8317',
      fetchFn as typeof fetch,
      async () => { throw new Error('no client key'); },
    );

    await expect(provider.extract<ExtractedPayload>('summarize', { type: 'object' }))
      .rejects.toSatisfy((error: unknown) => isExtractionProviderAuthError(error));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects with ExtractionProviderAuthError on cliproxy HTTP 401, and a plain Error (not the auth class) on HTTP 400', async () => {
    const unauthorizedFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 }));
    const unauthorizedProvider = new CliproxyExtractionProvider('http://127.0.0.1:8317', unauthorizedFetch as typeof fetch, stubReadKey);

    await expect(unauthorizedProvider.extract<ExtractedPayload>('summarize', { type: 'object' })).rejects.toSatisfy((error: unknown) => isExtractionProviderAuthError(error));

    const badRequestFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unknown provider for model X' } }), { status: 400 }));
    const badRequestProvider = new CliproxyExtractionProvider('http://127.0.0.1:8317', badRequestFetch as typeof fetch, stubReadKey);

    await expect(badRequestProvider.extract<ExtractedPayload>('summarize', { type: 'object' })).rejects.toSatisfy((error: unknown) => error instanceof Error && !isExtractionProviderAuthError(error));
  });
});
