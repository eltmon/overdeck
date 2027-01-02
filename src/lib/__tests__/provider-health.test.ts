import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const proxyMocks = vi.hoisted(() => ({
  ensureOpenAICompatibleProxyRunning: vi.fn(),
}));

vi.mock('../openai-compatible-proxy.js', () => ({
  ensureOpenAICompatibleProxyRunning: proxyMocks.ensureOpenAICompatibleProxyRunning,
  getOpenAICompatibleProxyBaseUrl: vi.fn((provider: string) => `http://127.0.0.1:12436/${provider}`),
}));

const { invalidateProbeCache, probeProvider, validateProviderHealth, xaiUnavailableModels } = await import('../provider-health.js');
const { PROVIDERS } = await import('../providers.js');

describe('provider health Nous probe path (PAN-1168)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    invalidateProbeCache();
    proxyMocks.ensureOpenAICompatibleProxyRunning.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    invalidateProbeCache();
    vi.useRealTimers();
  });

  it('probes Nous with GET /v1/models instead of POST /v1/messages', async () => {
    const fetchMock = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeProvider(
      { ...PROVIDERS.nous, baseUrl: 'http://proxy.test/nous' },
      'sk-nous-test',
      'qwen/qwen3.6-plus',
    )).resolves.toEqual({ ok: true });

    expect(proxyMocks.ensureOpenAICompatibleProxyRunning).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://proxy.test/nous/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-nous-test',
          accept: 'application/json',
        }),
      }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/v1/messages'),
      expect.anything(),
    );
  });

  it('classifies Nous /v1/models 401 responses as auth failures', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":{"message":"bad token"}}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeProvider(
      { ...PROVIDERS.nous, baseUrl: 'http://proxy.test/nous' },
      'sk-nous-auth-fails',
      'qwen/qwen3.6-plus',
    )).resolves.toEqual({
      ok: false,
      kind: 'auth',
      status: 401,
      message: 'bad token',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://proxy.test/nous/v1/models',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('keeps non-Nous providers on POST /v1/messages', async () => {
    const fetchMock = vi.fn(async () => new Response('{"content":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeProvider(
      PROVIDERS.minimax,
      'sk-minimax-test',
      'minimax-m2.7',
    )).resolves.toEqual({ ok: true });

    expect(proxyMocks.ensureOpenAICompatibleProxyRunning).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.minimax.io/anthropic/v1/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-minimax-test',
          'anthropic-version': '2023-06-01',
        }),
        body: JSON.stringify({
          model: 'minimax-m2.7',
          max_tokens: 1,
          messages: [{ role: 'user', content: '.' }],
        }),
      }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/v1/models'),
      expect.anything(),
    );
  });
});

describe('provider health xAI probe path (PAN-6367)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    invalidateProbeCache('xai');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    invalidateProbeCache('xai');
    vi.useRealTimers();
  });

  it('probes xAI with GET /v1/models and no local proxy', async () => {
    const fetchMock = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeProvider(PROVIDERS.xai, 'xai-test', 'grok-4.7')).resolves.toEqual({ ok: true });

    expect(proxyMocks.ensureOpenAICompatibleProxyRunning).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.x.ai/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer xai-test' }),
      }),
    );
  });

  it('classifies an xAI 401 as an auth failure without posting a message', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeProvider(PROVIDERS.xai, 'xai-bad', 'grok-4.7')).resolves.toMatchObject({
      ok: false,
      kind: 'auth',
    });

    expect(fetchMock).toHaveBeenCalledWith('https://api.x.ai/v1/models', expect.objectContaining({ method: 'GET' }));
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.anything());
  });
});

describe('xAI beta model access (PAN-8565)', () => {
  const listing = (...ids: string[]) => vi.fn(async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 }));

  beforeEach(() => {
    vi.useFakeTimers();
    invalidateProbeCache('xai');
    vi.stubEnv('XAI_API_KEY', 'xai-test');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    invalidateProbeCache('xai');
    vi.useRealTimers();
  });

  it('refuses a launch of grok-5-beta when the key does not list it, naming the reason', async () => {
    vi.stubGlobal('fetch', listing('grok-4.7'));

    await expect(validateProviderHealth('grok-5-beta')).rejects.toMatchObject({
      model: 'grok-5-beta',
      probeResult: { kind: 'access' },
      message: expect.stringContaining('Needs beta access from xAI'),
    });
  });

  it('lets a key that lists grok-5-beta start it, and another model on any key', async () => {
    vi.stubGlobal('fetch', listing('grok-4.7', 'grok-5-beta'));
    await expect(validateProviderHealth('grok-5-beta')).resolves.toBeUndefined();
    await expect(xaiUnavailableModels('xai-test')).resolves.toEqual({});

    invalidateProbeCache('xai');
    vi.stubGlobal('fetch', listing('grok-4.7'));
    await expect(validateProviderHealth('grok-4.7')).resolves.toBeUndefined();
    await expect(xaiUnavailableModels('xai-test')).resolves.toEqual({
      'grok-5-beta': 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.',
    });
  });

  it('gives up on a list whose body stalls, and lets the launch go on', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { signal: AbortSignal }) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    })));
    const launch = validateProviderHealth('grok-5-beta');
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(launch).resolves.toBeUndefined();
  });

  it('calls nothing unavailable when the list cannot be read', async () => {
    vi.stubGlobal('fetch', listing());
    await expect(validateProviderHealth('grok-5-beta')).resolves.toBeUndefined();
    await expect(xaiUnavailableModels('xai-test')).resolves.toEqual({});
  });
});
