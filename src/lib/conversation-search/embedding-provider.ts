import { createOpenAI } from '@ai-sdk/openai';
import { embedMany as aiEmbedMany } from 'ai';
import type { EmbeddingKeySource } from '@overdeck/contracts';
import { createHash } from 'node:crypto';

import { getConversationSearchConfig, loadConfigSync, type NormalizedConversationSearchConfig } from '../config-yaml.js';
import { networkFetch } from '../network/outbound.js';

export type ConversationEmbeddingProviderName = 'openai';

export interface ConversationEmbeddingResult {
  embeddings: Float32Array[];
  model: string;
  tokenCount?: number;
}

export interface ConversationEmbeddingCostEstimate {
  provider: ConversationEmbeddingProviderName;
  model: string;
  tokenCount: number;
  pricePerMillionTokens: number;
  estimatedUsd: number;
}

export interface ConversationEmbeddingProvider {
  provider: ConversationEmbeddingProviderName;
  model: string;
  enabled: boolean;
  unavailableReason?: string;
  /** Search is on and only the OpenAI key is missing: an offer, not a fault (PAN-8159). */
  unavailableKind?: 'no-key';
  /** Where the resolved OpenAI key came from; set only on the enabled provider (PAN-6733). */
  apiKeySource?: EmbeddingKeySource;
  embed(texts: string[], options?: { signal?: AbortSignal }): Promise<ConversationEmbeddingResult>;
  estimateCost(texts: string[]): ConversationEmbeddingCostEstimate;
}

export interface CreateConversationEmbeddingProviderOptions {
  config?: NormalizedConversationSearchConfig;
  env?: NodeJS.ProcessEnv;
  embedMany?: AiEmbedMany;
  createOpenAI?: OpenAIFactory;
}

type AiEmbedMany = (input: { model: unknown; values: string[]; abortSignal?: AbortSignal }) => Promise<{
  embeddings: number[][];
  usage?: { tokens?: number; totalTokens?: number };
}>;

type OpenAIFactory = (options: { apiKey: string; fetch?: typeof fetch }) => { embedding: (model: string) => unknown };

const OPENAI_DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY';
const APPROX_CHARS_PER_TOKEN = 4;

const OPENAI_EMBEDDING_PRICES_PER_MILLION: Record<string, number> = {
  'text-embedding-3-small': 0.02,
  'text-embedding-3-large': 0.13,
};

export class ConversationEmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationEmbeddingUnavailableError';
  }
}

/** PAN-7396: indexing is background work, although it is a POST. A search a person typed names the foreground lane. */
const embeddingFetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: RequestInit) => networkFetch(input instanceof Request ? input.url : String(input), init, { write: false }),
  fetch,
);

export function createConversationEmbeddingProvider(
  options: CreateConversationEmbeddingProviderOptions = {},
): ConversationEmbeddingProvider {
  const config = options.config ?? getConversationSearchConfig();
  const provider = config.provider as ConversationEmbeddingProviderName;

  if (!config.enabled) return unavailableProvider(provider, config.model, 'conversationSearch is disabled');
  if (provider !== 'openai') return unavailableProvider('openai', config.model, `Unsupported conversationSearch provider: ${config.provider}`);

  const env = options.env ?? process.env;
  const apiKey = resolveOpenAiApiKey(config, env, options.env !== undefined);
  const apiKeyValue = apiKey.value;
  if (!apiKeyValue) return unavailableProvider(provider, config.model, apiKey.reason, 'no-key');

  const embedMany = options.embedMany ?? (aiEmbedMany as AiEmbedMany);
  const createProvider = options.createOpenAI ?? (createOpenAI as OpenAIFactory);

  return {
    provider,
    model: config.model,
    enabled: true,
    apiKeySource: apiKey.source,
    estimateCost: (texts) => estimateConversationEmbeddingCost(texts, { provider, model: config.model }),
    embed: async (texts, embedOptions) => {
      if (texts.length === 0) return { embeddings: [], model: config.model, tokenCount: 0 };
      const openai = createProvider({ apiKey: apiKeyValue, fetch: embeddingFetch });
      const result = await embedMany({ model: openai.embedding(config.model), values: texts, abortSignal: embedOptions?.signal });
      return {
        embeddings: result.embeddings.map((embedding) => new Float32Array(embedding)),
        model: config.model,
        tokenCount: result.usage?.tokens ?? result.usage?.totalTokens,
      };
    },
  };
}

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function resolveOpenAiApiKey(
  config: NormalizedConversationSearchConfig,
  env: NodeJS.ProcessEnv,
  envWasExplicit: boolean,
): { value?: string; reason: string; source?: EmbeddingKeySource } {
  // `apiKeyRef` names an environment variable holding the key (default OPENAI_API_KEY).
  // It is a *reference* and is never echoed below: a legacy/mis-saved config can store a
  // literal API key here, and `reason` is surfaced verbatim in the dashboard UI.
  const ref = config.apiKeyRef?.trim() || OPENAI_DEFAULT_API_KEY_ENV;
  const envValue = env[ref];
  // PAN-6733: report the env var name only when it is a real variable name; apiKeyRef can hold a literal key.
  if (envValue) return { value: envValue, reason: '', source: { kind: 'env', envVar: ENV_VAR_NAME_RE.test(ref) ? ref : 'the configured environment variable' } };

  // Fall back to the OpenAI key from the central API Keys config section (the source the
  // dashboard populates). Skipped when env is injected explicitly (tests) to stay hermetic.
  const configValue = envWasExplicit ? undefined : resolveConfiguredOpenAiApiKey();
  if (configValue) return { value: configValue, reason: '', source: { kind: 'settings' } };

  return { reason: 'OpenAI API key not found. Add it under Settings → Providers → OpenAI.' };
}

function resolveConfiguredOpenAiApiKey(): string | undefined {
  try {
    return loadConfigSync().config.apiKeys.openai || undefined;
  } catch {
    return undefined;
  }
}

/** PAN-6733: changes when the resolved OpenAI key changes; '' when none. Only for in-memory cache signatures — never log or return it. */
export function conversationEmbeddingKeyFingerprint(
  config: NormalizedConversationSearchConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveOpenAiApiKey(config, env, env !== process.env).value;
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

export function estimateConversationEmbeddingCost(
  texts: string[],
  options: { provider?: ConversationEmbeddingProviderName; model?: string } = {},
): ConversationEmbeddingCostEstimate {
  const provider = options.provider ?? 'openai';
  const model = options.model ?? 'text-embedding-3-small';
  const tokenCount = estimateTokenCount(texts);
  const pricePerMillionTokens = OPENAI_EMBEDDING_PRICES_PER_MILLION[model] ?? OPENAI_EMBEDDING_PRICES_PER_MILLION['text-embedding-3-small'];
  return {
    provider,
    model,
    tokenCount,
    pricePerMillionTokens,
    estimatedUsd: (tokenCount / 1_000_000) * pricePerMillionTokens,
  };
}

export function estimateTokenCount(texts: string[]): number {
  return texts.reduce((sum, text) => sum + Math.ceil(text.length / APPROX_CHARS_PER_TOKEN), 0);
}

function unavailableProvider(
  provider: ConversationEmbeddingProviderName,
  model: string,
  reason: string,
  kind?: 'no-key',
): ConversationEmbeddingProvider {
  return {
    provider,
    model,
    enabled: false,
    unavailableReason: reason,
    ...(kind ? { unavailableKind: kind } : {}),
    estimateCost: (texts) => estimateConversationEmbeddingCost(texts, { provider, model }),
    embed: async () => {
      throw new ConversationEmbeddingUnavailableError(reason);
    },
  };
}
