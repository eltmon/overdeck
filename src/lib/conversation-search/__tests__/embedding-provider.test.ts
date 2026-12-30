import { describe, expect, it, vi } from 'vitest';

import {
  ConversationEmbeddingUnavailableError,
  conversationEmbeddingKeyFingerprint,
  createConversationEmbeddingProvider,
  estimateConversationEmbeddingCost,
  estimateTokenCount,
} from '../embedding-provider.js';
import { loadConfigSync, type NormalizedConversationSearchConfig } from '../../config-yaml.js';
import { networkFetch } from '../../network/outbound.js';

vi.mock('../../network/outbound.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../network/outbound.js')>();
  return { ...actual, networkFetch: vi.fn() };
});

vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return { ...actual, loadConfigSync: vi.fn() };
});

function config(overrides: Partial<NormalizedConversationSearchConfig> = {}): NormalizedConversationSearchConfig {
  return {
    enabled: true,
    provider: 'openai',
    model: 'text-embedding-3-small',
    apiKeyRef: undefined,
    dbPath: '/tmp/embeddings.db',
    ...overrides,
  };
}

describe('conversation embedding provider', () => {
  it('embeds texts in one batch using the configured OpenAI model', async () => {
    const embeddingModel = { id: 'embedding-model' };
    const createOpenAI = vi.fn(() => ({ embedding: vi.fn(() => embeddingModel) }));
    const embedMany = vi.fn(async () => ({
      embeddings: [[0.1, 0.2], [0.3, 0.4]],
      usage: { tokens: 12 },
    }));

    const provider = createConversationEmbeddingProvider({
      config: config({ model: 'text-embedding-3-large', apiKeyRef: 'PAN_OPENAI_KEY' }),
      env: { PAN_OPENAI_KEY: 'sk-test' },
      createOpenAI,
      embedMany,
    });

    const result = await provider.embed(['alpha', 'beta']);

    expect(createOpenAI).toHaveBeenCalledWith({ apiKey: 'sk-test', fetch: expect.any(Function) });
    expect(embedMany).toHaveBeenCalledWith({ model: embeddingModel, values: ['alpha', 'beta'] });
    expect(result.model).toBe('text-embedding-3-large');
    expect(result.tokenCount).toBe(12);
    expect(result.embeddings).toEqual([new Float32Array([0.1, 0.2]), new Float32Array([0.3, 0.4])]);
  });

  // PAN-7814: the real `ai` and `@ai-sdk/openai`, so a major of either cannot break the request unseen.
  it('embeds two texts through the real packages and the background lane', async () => {
    vi.mocked(networkFetch).mockResolvedValue(new Response(JSON.stringify({
      data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }],
      usage: { prompt_tokens: 7, total_tokens: 7 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = createConversationEmbeddingProvider({ config: config(), env: { OPENAI_API_KEY: 'sk-test' } });

    const result = await provider.embed(['alpha', 'beta']);

    expect(result.embeddings).toEqual([new Float32Array([0.1, 0.2]), new Float32Array([0.3, 0.4])]);
    expect(result.tokenCount).toBe(7);
    expect(networkFetch).toHaveBeenCalledOnce();
    expect(networkFetch).toHaveBeenCalledWith('https://api.openai.com/v1/embeddings', expect.anything(), { write: false });
  });

  it('returns unavailable when disabled or missing an API key', async () => {
    const disabled = createConversationEmbeddingProvider({ config: config({ enabled: false }), env: { OPENAI_API_KEY: 'sk-test' } });
    await expect(disabled.embed(['hello'])).rejects.toThrow(ConversationEmbeddingUnavailableError);

    const missingKey = createConversationEmbeddingProvider({ config: config({ apiKeyRef: 'MISSING_KEY' }), env: {} });
    expect(missingKey.enabled).toBe(false);
    expect(missingKey.unavailableReason).toMatch(/OpenAI API key not found/);
    await expect(missingKey.embed(['hello'])).rejects.toThrow(/OpenAI API key not found/);
  });

  it('reports a missing key as a fact, in words without an environment variable name (PAN-8159)', () => {
    const missingKey = createConversationEmbeddingProvider({ config: config(), env: {} });
    expect(missingKey.unavailableKind).toBe('no-key');
    // The reindex dialog and its toast show this reason word for word.
    expect(missingKey.unavailableReason).toBe('OpenAI API key not found. Add it under Settings → Providers → OpenAI.');

    const off = createConversationEmbeddingProvider({ config: config({ enabled: false }), env: {} });
    const unsupported = createConversationEmbeddingProvider({ config: config({ provider: 'other' as 'openai' }), env: {} });
    const ready = createConversationEmbeddingProvider({ config: config(), env: { OPENAI_API_KEY: 'sk-test' } });
    for (const provider of [off, unsupported, ready]) expect(provider).not.toHaveProperty('unavailableKind');
  });

  it('never echoes a mis-saved literal key from apiKeyRef into the unavailable reason', () => {
    // Regression for the dashboard leak: an older UI let users paste a raw key into
    // apiKeyRef (a field meant to hold an env-var *name*). The status string must not
    // surface that secret. env:{} keeps it hermetic (skips the central-config fallback).
    const secret = 'sk-proj-SHOULD-NOT-LEAK-0123456789abcdef';
    const provider = createConversationEmbeddingProvider({ config: config({ apiKeyRef: secret }), env: {} });
    expect(provider.enabled).toBe(false);
    expect(provider.unavailableReason).not.toContain(secret);
    expect(provider.unavailableReason).toMatch(/Settings → Providers → OpenAI/);
  });

  it('falls back to the central apiKeys.openai when the env var is absent', async () => {
    vi.mocked(loadConfigSync).mockReturnValue({
      config: { apiKeys: { openai: 'sk-central' } },
    } as unknown as ReturnType<typeof loadConfigSync>);
    const createOpenAI = vi.fn(() => ({ embedding: vi.fn(() => ({ id: 'm' })) }));
    const embedMany = vi.fn(async () => ({ embeddings: [[0.5]], usage: { tokens: 1 } }));

    // No env injected → production path → resolves apiKeys.openai from (mocked) config,
    // even though apiKeyRef holds a stale literal value that matches no env var.
    const provider = createConversationEmbeddingProvider({
      config: config({ apiKeyRef: 'sk-proj-stale-literal' }),
      createOpenAI,
      embedMany,
    });

    expect(provider.enabled).toBe(true);
    await provider.embed(['x']);
    expect(createOpenAI).toHaveBeenCalledWith({ apiKey: 'sk-central', fetch: expect.any(Function) });
    expect(provider.apiKeySource).toEqual({ kind: 'settings' });
  });

  it('reports the env var name as the key source when the env var wins (PAN-6733)', () => {
    const provider = createConversationEmbeddingProvider({
      config: config(),
      env: { OPENAI_API_KEY: 'sk-x' },
    });
    expect(provider.apiKeySource).toEqual({ kind: 'env', envVar: 'OPENAI_API_KEY' });
  });

  it('never surfaces a literal key stashed in apiKeyRef as the env var name (PAN-6733)', () => {
    const literal = 'sk-proj-literal';
    const provider = createConversationEmbeddingProvider({
      config: config({ apiKeyRef: literal }),
      env: { [literal]: 'v' },
    });
    expect(provider.apiKeySource).toEqual({ kind: 'env', envVar: 'the configured environment variable' });
    expect(JSON.stringify(provider.apiKeySource)).not.toContain(literal);
  });

  it('returns an empty embedding batch without calling the provider', async () => {
    const embedMany = vi.fn();
    const provider = createConversationEmbeddingProvider({
      config: config(),
      env: { OPENAI_API_KEY: 'sk-test' },
      createOpenAI: vi.fn(() => ({ embedding: vi.fn() })),
      embedMany,
    });

    await expect(provider.embed([])).resolves.toEqual({ embeddings: [], model: 'text-embedding-3-small', tokenCount: 0 });
    expect(embedMany).not.toHaveBeenCalled();
  });

  it('estimates token count and USD cost from configured model price', () => {
    expect(estimateTokenCount(['abcd', 'abcde'])).toBe(3);

    const estimate = estimateConversationEmbeddingCost(['a'.repeat(4000)], { model: 'text-embedding-3-large' });

    expect(estimate).toMatchObject({
      provider: 'openai',
      model: 'text-embedding-3-large',
      tokenCount: 1000,
      pricePerMillionTokens: 0.13,
    });
    expect(estimate.estimatedUsd).toBeCloseTo(0.00013);
  });

  describe('conversationEmbeddingKeyFingerprint (PAN-6733)', () => {
    it('differs between two keys, matches for the same key, and never contains the key', () => {
      const fingerprintA = conversationEmbeddingKeyFingerprint(config(), { OPENAI_API_KEY: 'sk-a' });
      const fingerprintA2 = conversationEmbeddingKeyFingerprint(config(), { OPENAI_API_KEY: 'sk-a' });
      const fingerprintB = conversationEmbeddingKeyFingerprint(config(), { OPENAI_API_KEY: 'sk-b' });

      expect(fingerprintA).toBe(fingerprintA2);
      expect(fingerprintA).not.toBe(fingerprintB);
      expect(fingerprintA).not.toContain('sk-a');
      expect(fingerprintB).not.toContain('sk-b');
    });

    it('is empty when no key resolves', () => {
      expect(conversationEmbeddingKeyFingerprint(config(), {})).toBe('');
    });
  });
});
