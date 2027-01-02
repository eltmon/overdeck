/**
 * Model Fallback Strategy
 *
 * When a non-Anthropic model is selected but its API key is missing,
 * automatically fallback to an equivalent Anthropic model. This ensures
 * Overdeck always works even without configuring external providers.
 */

import { ModelId, AnthropicModel } from './settings.js';
import { resolveModelId, MODEL_CAPABILITIES, MODEL_DEPRECATIONS } from './model-capabilities.js';
import { isGatewayModel } from './fleet/gateway-model-id.js';
import type { SubscriptionPlan } from './subscription-types.js';

/**
 * AI model provider types
 */
export type ModelProvider = 'anthropic' | 'openai' | 'google' | 'kimi' | 'minimax' | 'openrouter' | 'zai' | 'mimo' | 'nous' | 'dashscope' | 'xai' | 'groq' | 'cerebras' | 'mistral' | 'quantumllama' | 'meta' | 'opencode' | 'opencode-go' | 'grok' | 'ollama' | 'custom';

/**
 * Map of model ID to provider
 */
const MODEL_PROVIDERS: Record<ModelId, ModelProvider> = {
  'muse-wonder-1.0': 'meta',
  'muse-spark-1.3': 'meta',
  'muse-spark-1.3-contributor': 'meta',
  'muse-ember-1.0': 'meta',
  'muse-ember-1.1': 'meta',
  'muse-wonder-full-1.0': 'meta',
  // Anthropic models
  'claude-fable-5-2': 'anthropic',
  'claude-fable-5-1': 'anthropic',
  'claude-fable-5': 'anthropic',
  'claude-opus-5-6': 'anthropic',
  'claude-opus-5-5': 'anthropic',
  'claude-opus-5': 'anthropic',
  'claude-opus-4-8': 'anthropic',
  'claude-opus-4-7': 'anthropic',
  'claude-opus-4-6': 'anthropic',
  'claude-sonnet-5-6': 'anthropic',
  'claude-sonnet-5-5': 'anthropic',
  'claude-sonnet-5': 'anthropic',
  'claude-sonnet-4-6': 'anthropic',
  'claude-sonnet-4-5': 'anthropic',
  'claude-haiku-5-5': 'anthropic',
  'claude-haiku-4-5': 'anthropic',

  // OpenAI models (supported per Codex CLI catalog, 2026-09-07)
  'gpt-6.3-astra': 'openai',
  'gpt-6.2-astra': 'openai',
  'gpt-6.2-sol': 'openai',
  'gpt-6-astra': 'openai',
  'gpt-5.6-sol': 'openai',
  'gpt-5.6-terra': 'openai',
  'gpt-5.6-luna': 'openai',
  'gpt-6-sol': 'openai',
  'gpt-6-luna': 'openai',
  'gpt-6.1-sol': 'openai',
  'gpt-6.1-terra': 'openai',
  'gpt-6-rosalind': 'openai',
  'gpt-6-astra-law': 'openai',
  'gpt-5.5': 'openai',
  'gpt-5.4': 'openai',
  'gpt-5.4-mini': 'openai',
  'gpt-5.3-codex': 'openai',
  'gpt-5.3-codex-spark': 'openai',
  'gpt-5.2': 'openai',

  // OpenAI retired (kept for backward compat with saved configs; migrated
  // out via MODEL_DEPRECATIONS in src/lib/model-capabilities.ts)
  'gpt-5.5-pro': 'openai',
  'gpt-5.4-pro': 'openai',
  'o3': 'openai',
  'o4-mini': 'openai',
  'o3-deep-research': 'openai',
  'gpt-4o': 'openai',
  'gpt-4o-mini': 'openai',

  // Google models (current)
  'gemini-4-argon': 'google',
  'gemini-4-neon': 'google',
  'gemini-4-carbon': 'google',
  'gemini-4-hydrogen': 'google',
  'gemini-helium': 'google',
  'gemini-3.8-flash': 'google',
  'gemini-3.6-flash': 'google',
  'gemini-3.5-flash-lite': 'google',
  'gemini-3.1-pro-preview': 'google',
  'gemini-3-flash-preview': 'google',
  'gemini-3.1-flash-lite-preview': 'google',
  'gemini-3.1-flash-lite': 'google',

  // Google legacy
  'gemini-3-pro-preview': 'google',
  'gemini-2.5-pro': 'google',
  'gemini-2.5-flash': 'google',

  // Kimi models
  'k3.1-pro': 'kimi',
  'k3.1-pro-highspeed': 'kimi',
  'k3.2-flash': 'kimi',
  'k3': 'kimi',
  'k3[1m]': 'kimi',
  'kimi-k2.7-code': 'kimi',
  'kimi-k2.6': 'kimi',
  'kimi-k2.5': 'kimi',
  'kimi-k2': 'kimi',
  'K2.6-code-preview': 'kimi',

  // MiniMax models
  'minimax-m2.7': 'minimax',
  'minimax-m2.7-highspeed': 'minimax',
  'MiniMax-M3': 'minimax',
  'MiniMax-M3.1-Flash': 'minimax',
  'MiniMax-M4': 'minimax',
  'MiniMax-M4-Highspeed': 'minimax',

  // Z.AI models
  'glm-5.4': 'zai',
  'glm-5.3': 'zai',
  'glm-5.3-flash': 'zai',
  'glm-5.3-flashx': 'zai',
  'glm-5.2': 'zai',
  'glm-5.1': 'zai',
  'glm-4.7': 'zai',
  'glm-4.7-flash': 'zai',

  // MiMo models
  'mimo-v2.6-pro': 'mimo',
  'mimo-v2.6-flash': 'mimo',
  'mimo-v2.6-pro-ultraspeed': 'mimo',
  'mimo-v2.5-pro': 'mimo',
  'mimo-v2.5': 'mimo',

  // Nous Portal models
  'qwen/qwen3.6-plus': 'nous',

  // DashScope models
  'qwen3-max': 'dashscope',
  'qwen3-coder-plus': 'dashscope',
  'qwen3-plus': 'dashscope',
  'qwen3.7-max': 'dashscope',
  'qwen3.7-plus': 'dashscope',
  'qwen3.8-flash': 'dashscope',
  'qwen3.8-max': 'dashscope',
  'qwen4-max': 'dashscope',

  // xAI models
  'grok-build-0.1': 'xai',
  'grok-5-beta': 'xai',
  'grok-4.7': 'xai',
  'grok-4.6': 'xai',
  'grok-4.5': 'xai',
  'grok-4.3': 'xai',

  // Grok Build CLI models (grok harness, grok sign-in)
  'grok/grok-4.7': 'grok',
  'grok/grok-4.7-build-fast': 'grok',
  'grok/grok-4.6': 'grok',
  'grok/grok-4.5': 'grok',

  // Groq models
  'openai/gpt-oss-120b': 'groq',
  'openai/gpt-oss-20b': 'groq',
  'qwen/qwen3.8-27b': 'groq',

  // Cerebras models
  'gpt-oss-120b': 'cerebras',
  'qwen-3.8-27b': 'cerebras',
  'inkling-2-small': 'cerebras',

  // Mistral models
  'mistral-large-latest': 'mistral',
  'mistral-small-latest': 'mistral',
  'mistral-large-4-0': 'mistral',
  'mistral-5-flash': 'mistral',
  'mistral-5-nano': 'mistral',

  // QuantumLlama models (synthetic benchmark provider, PAN-3252)
  'ql-reason-70b': 'quantumllama',
  'ql-swift-8b': 'quantumllama',
  'ql-nano-1b': 'quantumllama',
} as Record<ModelId | string, ModelProvider>;

/**
 * Fallback mapping: non-Anthropic model → Anthropic equivalent
 *
 * Mapping strategy:
 * - Premium models (GPT-5.2, O3, Gemini Pro) → Sonnet 5.5 (good balance)
 * - Economy models (GPT-4o-mini, Gemini Flash) → Haiku 4.5
 * - GPT-4o → Sonnet 5.5 (similar tier)
 *
 * Note: We intentionally avoid Opus 4.6 as default fallback to keep costs reasonable.
 * Users who want Opus can explicitly set it in their config.
 */
const FALLBACK_MAP: Record<string, AnthropicModel> = {
  // OpenAI → Anthropic
  'gpt-6.3-astra': 'claude-sonnet-5-5', // GPT-6.3 flagship → Sonnet
  'gpt-6.2-astra': 'claude-sonnet-5-5', // GPT-6.2 flagship → Sonnet
  'gpt-6.2-sol': 'claude-sonnet-5-5', // GPT-6.2 mid tier → Sonnet
  'gpt-6-astra': 'claude-sonnet-5-5', // GPT-6 flagship → Sonnet
  'gpt-5.6-sol': 'claude-sonnet-5-5', // Flagship model → Sonnet
  'gpt-5.6-terra': 'claude-sonnet-5-5', // Balanced model → Sonnet
  'gpt-5.6-luna': 'claude-haiku-4-5', // Fast/cheap tier → Haiku
  'gpt-6-sol': 'claude-sonnet-5-5', // GPT-6 mid tier → Sonnet
  'gpt-6-luna': 'claude-haiku-4-5', // GPT-6 fast/cheap tier → Haiku
  'gpt-6.1-sol': 'claude-sonnet-5-5', // GPT-6.1 mid tier → Sonnet
  'gpt-6.1-terra': 'claude-sonnet-5-5', // GPT-6.1 workhorse tier → Sonnet
  'gpt-6-rosalind': 'claude-sonnet-5-5', // GPT-6 domain model → Sonnet
  'gpt-6-astra-law': 'claude-sonnet-5-5', // GPT-6 Astra legal configuration → Sonnet
  'gpt-5.5': 'claude-sonnet-5-5', // Flagship model → Sonnet
  'gpt-5.5-pro': 'claude-sonnet-5-5', // Top-tier model → Sonnet
  'gpt-5.4': 'claude-sonnet-5-5', // Flagship model → Sonnet
  'gpt-5.4-mini': 'claude-haiku-4-5', // Mid-tier → Haiku
  'gpt-5.4-pro': 'claude-sonnet-5-5', // Top-tier model → Sonnet
  'gpt-5.3-codex': 'claude-sonnet-5-5', // Coding flagship → Sonnet
  'gpt-5.3-codex-spark': 'claude-haiku-4-5', // Ultra-fast coder → Haiku
  'gpt-5.2': 'claude-sonnet-5-5', // Previous-gen flagship → Sonnet
  'o3': 'claude-sonnet-5-5', // Reasoning model → Sonnet
  'o4-mini': 'claude-sonnet-5-5', // Compact reasoning model → Sonnet
  // Retired OpenAI IDs — mappings preserve semantic tier intent
  'o3-deep-research': 'claude-sonnet-5-5',
  // Active OpenAI API names — NOT deprecated. Included here so configs using these
  // IDs still fall back correctly if the OpenAI provider is disabled.
  'gpt-4o': 'claude-sonnet-5-5', // flagship-tier → Sonnet
  'gpt-4o-mini': 'claude-haiku-4-5', // economy-tier → Haiku

  // Google → Anthropic
  'gemini-4-argon': 'claude-sonnet-5-5', // Flagship → Sonnet
  'gemini-4-neon': 'claude-sonnet-5-5', // Flagship → Sonnet
  'gemini-4-carbon': 'claude-sonnet-5-5', // Flagship → Sonnet
  'gemini-4-hydrogen': 'claude-haiku-4-5', // Fast model → Haiku
  'gemini-helium': 'claude-haiku-4-5', // Fast model → Haiku
  'gemini-3.1-pro-preview': 'claude-sonnet-5-5', // Flagship → Sonnet
  'gemini-3-flash-preview': 'claude-haiku-4-5', // Fast model → Haiku
  'gemini-3.6-flash': 'claude-haiku-4-5', // Fast model → Haiku
  'gemini-3.1-flash-lite-preview': 'claude-haiku-4-5', // Budget model → Haiku
  'gemini-3.1-flash-lite': 'claude-haiku-4-5', // Budget model → Haiku
  // Deprecated Google IDs
  'gemini-3-pro-preview': 'claude-sonnet-5-5',
  'gemini-2.5-pro': 'claude-sonnet-5-5',
  'gemini-2.5-flash': 'claude-haiku-4-5',

  // Kimi → Anthropic
  'k3.1-pro': 'claude-sonnet-5-5', // K3.1 flagship → Sonnet
  'k3.1-pro-highspeed': 'claude-sonnet-5-5', // K3.1 flagship → Sonnet
  'k3.2-flash': 'claude-haiku-4-5', // Fast model → Haiku
  'k3': 'claude-sonnet-5-5', // Coding flagship → Sonnet
  'k3[1m]': 'claude-sonnet-5-5', // Long-context coding flagship → Sonnet
  'kimi-k2.7-code': 'claude-sonnet-5-5', // Coding flagship → Sonnet
  'kimi-k2.6': 'claude-sonnet-5-5', // Latest flagship → Sonnet
  'kimi-k2.5': 'claude-sonnet-5-5', // Premium model → Sonnet
  'kimi-k2': 'claude-sonnet-5-5', // Previous gen
  'K2.6-code-preview': 'claude-sonnet-5-5',

  // MiniMax → Anthropic
  'minimax-m2.7': 'claude-sonnet-5-5', // Near-Opus performance → Sonnet
  'minimax-m2.7-highspeed': 'claude-sonnet-5-5', // Same quality, faster → Sonnet
  'MiniMax-M3': 'claude-sonnet-5-5', // Top-tier coding → Sonnet
  'MiniMax-M3.1-Flash': 'claude-sonnet-5-5',
  'MiniMax-M4': 'claude-sonnet-5-5',
  'MiniMax-M4-Highspeed': 'claude-sonnet-5-5',

  // Z.AI → Anthropic
  'glm-5.4': 'claude-sonnet-5-5', // Current GLM flagship → Sonnet
  'glm-5.3-flash': 'claude-haiku-4-5', // fast tier → Haiku
  'glm-5.3-flashx': 'claude-haiku-4-5', // fast tier → Haiku
  'glm-5.2': 'claude-sonnet-5-5', // Previous GLM flagship → Sonnet
  'glm-5.1': 'claude-sonnet-5-5', // Previous GLM flagship → Sonnet
  // Deprecated Z.AI IDs — explicit targets preserve tier semantics independent of
  // MODEL_DEPRECATIONS resolution order (both resolve glm-4.7→glm-5.1 then FALLBACK_MAP,
  // and direct FALLBACK_MAP lookup; explicit entries make the result deterministic).
  'glm-4.7': 'claude-sonnet-5-5', // strong-tier → Sonnet
  'glm-4.7-flash': 'claude-haiku-4-5', // economy-tier → Haiku

  // MiMo → Anthropic
  'mimo-v2.5-pro': 'claude-sonnet-5-5', // Flagship reasoning → Sonnet
  'mimo-v2.5': 'claude-sonnet-5-5', // Multimodal → Sonnet
  'mimo-v2.6-pro': 'claude-sonnet-5-5',
  'mimo-v2.6-flash': 'claude-sonnet-5-5',
  'mimo-v2.6-pro-ultraspeed': 'claude-sonnet-5-5',

  // Nous Portal → Anthropic
  'qwen/qwen3.6-plus': 'claude-sonnet-5-5',

  // DashScope → Anthropic
  'qwen3-max': 'claude-sonnet-5-5',
  'qwen3-coder-plus': 'claude-sonnet-5-5',
  'qwen3-plus': 'claude-haiku-4-5',
  'qwen3.7-max': 'claude-sonnet-5-5',
  'qwen3.8-max': 'claude-sonnet-5-5',
  'qwen4-max': 'claude-sonnet-5-5',

  // xAI → Anthropic
  'grok-build-0.1': 'claude-sonnet-5-5', // Coding flagship → Sonnet
  'grok-5-beta': 'claude-sonnet-5-5',
  'grok-4.7': 'claude-sonnet-5-5',
  'grok-4.6': 'claude-sonnet-5-5',
  'grok-4.5': 'claude-sonnet-5-5',
  'grok-4.3': 'claude-sonnet-5-5',

  // Groq → Anthropic
  'openai/gpt-oss-120b': 'claude-sonnet-5-5',
  'openai/gpt-oss-20b': 'claude-haiku-4-5',
  'qwen/qwen3.8-27b': 'claude-haiku-4-5',

  // Cerebras → Anthropic
  'gpt-oss-120b': 'claude-sonnet-5-5',
  'qwen-3.8-27b': 'claude-haiku-4-5',
  'inkling-2-small': 'claude-haiku-4-5',

  // Mistral → Anthropic
  'mistral-large-latest': 'claude-sonnet-5-5',
  'mistral-small-latest': 'claude-haiku-4-5',
  'mistral-large-4-0': 'claude-sonnet-5-5',
  'mistral-5-flash': 'claude-sonnet-5-5',
  'mistral-5-nano': 'claude-haiku-4-5',

  // QuantumLlama → Anthropic (synthetic benchmark provider, PAN-3252)
  'ql-reason-70b': 'claude-sonnet-5-5', // Flagship reasoning → Sonnet
  'ql-swift-8b': 'claude-haiku-4-5', // Mid-tier → Haiku
  'ql-nano-1b': 'claude-haiku-4-5', // Economy tier → Haiku
};

/**
 * Tier rank for OpenAI models: higher = more powerful, needs higher subscription
 * Used for within-provider tier-aware fallback.
 */
const MODEL_TIER_RANK: Record<string, number> = {
  // OpenAI tiers — addendum 2026-09-07 catalog (Codex CLI)
  'gpt-6.3-astra': 3,
  'gpt-6.2-astra': 3,
  'gpt-6.2-sol': 2,
  'gpt-6-astra': 3,
  'gpt-5.6-sol': 2,
  'gpt-5.6-terra': 2,
  'gpt-5.6-luna': 1,
  'gpt-6-sol': 2,
  'gpt-6-luna': 1,
  'gpt-6.1-sol': 2,
  'gpt-6.1-terra': 2,
  'gpt-6-rosalind': 3,
  'gpt-6-astra-law': 3,
  'gpt-5.5': 2,
  'gpt-5.4': 2,
  'gpt-5.3-codex': 2,
  'gpt-5.3-codex-spark': 1,
  'gpt-5.2': 2,
  'gpt-5.4-mini': 0,
  // Retired — kept for backward compat with saved configs until users
  // re-save (deprecation migrations in MODEL_DEPRECATIONS will rewrite them)
  'gpt-5.5-pro': 3,
  'gpt-5.4-pro': 3,
  'o3': 2,
  'o4-mini': 1,
};

/**
 * Tier rank for subscription plans
 */
const TIER_RANK: Record<SubscriptionPlan, number> = {
  free: 0,
  plus: 1,
  pro: 2,
};

/**
 * Check if a model ID is an OpenRouter model
 *
 * OpenRouter model IDs use the format "organization/model-name" (e.g., "qwen/qwen3.6-plus:free").
 * This is distinct from all other providers which use simple identifiers without slashes.
 */
/** Groq-native ids that carry a vendor prefix (console.groq.com/docs/models). */
const GROQ_SLASH_MODEL_IDS = new Set(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);

export function isOpenRouterModel(modelId: string): boolean {
  return modelId.includes('/') && !isGatewayModel(modelId) && modelId !== 'qwen/qwen3.6-plus' && !GROQ_SLASH_MODEL_IDS.has(modelId) && !modelId.startsWith('opencode/') && !modelId.startsWith('opencode-go/') && !modelId.startsWith('grok/') && !modelId.startsWith('kimi-code/');
}

/**
 * Get the provider for a model ID
 */
export function getModelProvider(modelId: ModelId | string): ModelProvider {
  if (isGatewayModel(modelId)) return 'custom';
  // Before the OpenRouter check: an Ollama tag may contain '/' (hf.co/... pulls).
  if (modelId.startsWith('ollama:')) return 'ollama';
  if (modelId.startsWith('opencode/')) return 'opencode';
  if (modelId.startsWith('opencode-go/')) return 'opencode-go';
  if (modelId.startsWith('grok/')) return 'grok';
  if (modelId.startsWith('kimi-code/')) return 'kimi';
  if (isOpenRouterModel(modelId)) return 'openrouter';
  const direct = (MODEL_PROVIDERS as Record<string, ModelProvider>)[modelId];
  if (direct) return direct;
  const resolved = resolveModelId(modelId);
  const resolvedProvider = (MODEL_PROVIDERS as Record<string, ModelProvider>)[resolved];
  if (resolvedProvider) return resolvedProvider;

  if (modelId.startsWith('gpt-')) return 'openai';
  if (modelId.startsWith('o1') || modelId.startsWith('o2') || modelId.startsWith('o3') || modelId.startsWith('o4')) return 'openai';
  if (modelId.startsWith('gemini-')) return 'google';
  if (modelId.startsWith('kimi-')) return 'kimi';
  if (modelId.toLowerCase().startsWith('minimax')) return 'minimax';
  if (modelId.startsWith('mimo-')) return 'mimo';
  if (modelId.startsWith('grok-')) return 'xai';
  if (modelId.startsWith('ql-')) return 'quantumllama';
  return 'anthropic';
}

/**
 * Get all models for a specific provider
 */
export function getModelsByProvider(provider: ModelProvider): ModelId[] {
  return Object.entries(MODEL_PROVIDERS)
    .filter(([_, p]) => p === provider)
    .map(([modelId]) => modelId as ModelId);
}

/**
 * Check if a provider is enabled (has API key configured)
 *
 * @param provider Provider to check
 * @param enabledProviders Set of enabled provider names
 * @returns true if provider is enabled or is Anthropic (always enabled)
 */
export function isProviderEnabled(
  provider: ModelProvider,
  enabledProviders: Set<ModelProvider>
): boolean {
  return enabledProviders.has(provider);
}

export const DEFAULT_QUICK_ENRICHMENT_MODEL = 'claude-haiku-4-5-20251001';
export const DEFAULT_DEEP_ENRICHMENT_MODEL = 'claude-sonnet-5-5';

export type EnrichmentTier = 1 | 2 | 3;

export interface EnrichmentTierConfig {
  quickModel: string | null;
  deepModel: string | null;
}

export const ENRICHMENT_TIER_MAX_MESSAGES: Record<EnrichmentTier, number | null> = {
  1: 3,
  2: 11,
  3: null,
};

export function selectEnrichmentModelForTier(tier: EnrichmentTier, config: EnrichmentTierConfig): string {
  if (tier === 1) return config.quickModel ?? DEFAULT_QUICK_ENRICHMENT_MODEL;
  return config.deepModel ?? DEFAULT_DEEP_ENRICHMENT_MODEL;
}

export function maxMessagesForEnrichmentTier(tier: EnrichmentTier): number | null {
  return ENRICHMENT_TIER_MAX_MESSAGES[tier];
}

/**
 * Get the best Anthropic model available at or below a given tier.
 * Used when a user cannot access their preferred tier model and we want
 * to keep them within the Anthropic (claudish) ecosystem before switching.
 */
function getBestAnthropicAtTier(
  targetTier: SubscriptionPlan,
  originalModelId: ModelId
): AnthropicModel {
  const targetRank = TIER_RANK[targetTier];
  const originalRank = MODEL_TIER_RANK[originalModelId] ?? 0;

  // Determine which tier Anthropic model to use
  if (targetRank >= 2 || originalRank >= 2) {
    // User is pro-tier or original was top-tier → use the current Sonnet.
    return 'claude-sonnet-5-5';
  }
  // User is free or plus tier → use Haiku 4.5 for economy
  return 'claude-haiku-4-5';
}

/**
 * Apply tier-aware fallback strategy for a model.
 *
 * Resolution order:
 * 1. If provider disabled → Anthropic equivalent (existing behavior)
 * 2. If userTier restricts model tier → within-provider downgrade if possible
 *    (e.g., gpt-5.4-pro → gpt-5.4 for plus user)
 * 3. If no same-tier model available → Anthropic equivalent
 *
 * @param modelId        Requested model
 * @param enabledProviders Set of enabled provider names
 * @param userTier       User's subscription tier (for OAuth users)
 * @returns              Best available model (possibly downgraded)
 */
function applyTierAwareFallbackSync(
  modelId: ModelId,
  enabledProviders: Set<ModelProvider>,
  unmappedFallback: ModelId,
  userTier?: SubscriptionPlan
): ModelId {
  const provider = getModelProvider(modelId);
  // Native Muse credentials are resolved by its CLI; never substitute another tier or provider.
  if (provider === 'meta') {
    if (!isProviderEnabled(provider, enabledProviders)) throw new Error('Meta (Muse) is disabled; enable it in Settings before selecting a Muse model');
    return modelId;
  }

  // PAN-8204: a gateway's model runs roles and workers on Pi or oh-my-pi; nothing may take its place.
  if (provider === 'custom') throw new Error(`${modelId} runs on a custom gateway, which background work cannot use. Choose another model for it.`);

  // Case 1: Provider disabled — use Anthropic equivalent if available
  if (!isProviderEnabled(provider, enabledProviders)) {
    const fallback = getFallbackModel(modelId, unmappedFallback);
    if (isProviderEnabled('anthropic', enabledProviders)) {
      console.warn(
        `Model ${modelId} requires ${provider} API key which is not configured, falling back to ${fallback}`
      );
      return fallback;
    }
    // Anthropic is also disabled — return original model and warn; caller must handle
    console.warn(
      `Model ${modelId} requires ${provider} API key which is not configured, and Anthropic is also disabled — keeping original model`
    );
    return modelId;
  }

  // Case 2: API key auth (userTier undefined) — no tier restriction
  if (userTier === undefined) {
    return modelId;
  }

  // Case 3: Check if model is accessible at user's tier
  const modelRank = MODEL_TIER_RANK[modelId] ?? 0;
  const userRank = TIER_RANK[userTier];

  if (modelRank <= userRank) {
    // Model is accessible at user's tier
    return modelId;
  }

  // Case 4: User tier too low — find best available model at user's tier in same provider
  const providerModels = getModelsByProvider(provider);
  const candidates = providerModels.filter((m) => {
    const mRank = MODEL_TIER_RANK[m] ?? 0;
    return mRank <= userRank;
  });

  if (candidates.length > 0) {
    // Find highest-tier candidate (closest to original)
    candidates.sort((a, b) => (MODEL_TIER_RANK[b] ?? 0) - (MODEL_TIER_RANK[a] ?? 0));
    const downgraded = candidates[0]!;
    console.warn(
      `Model ${modelId} requires higher subscription tier, downgrading to ${downgraded}`
    );
    return downgraded;
  }

  // Case 5: No same-tier model available — fall back to Anthropic equivalent if available
  if (isProviderEnabled('anthropic', enabledProviders)) {
    const fallback = getBestAnthropicAtTier(userTier, modelId);
    console.warn(
      `No ${provider} model available at tier ${userTier}, falling back to ${fallback}`
    );
    return fallback;
  }
  // Anthropic is also disabled — return original model and warn; caller must handle
  console.warn(
    `No ${provider} model available at tier ${userTier}, and Anthropic is also disabled — keeping original model`
  );
  return modelId;
}

/**
 * Apply fallback strategy for a model (legacy, no tier awareness)
 *
 * If the model's provider is disabled (no API key), return an Anthropic equivalent.
 * Otherwise, return the original model.
 *
 * @param modelId Requested model
 * @param enabledProviders Set of enabled provider names
 * @param unmappedFallback Configured `models.provider_fallback_model`, used for
 *   a disabled-provider model with no FALLBACK_MAP entry
 * @returns Original model if provider enabled, otherwise Anthropic fallback
 */
export function applyFallback(
  modelId: ModelId,
  enabledProviders: Set<ModelProvider>,
  unmappedFallback: ModelId,
): ModelId {
  return applyTierAwareFallbackSync(modelId, enabledProviders, unmappedFallback, undefined);
}

/**
 * Get the fallback model for a given model (useful for preview/display)
 *
 * @param modelId Model to get fallback for
 * @param unmappedFallback Configured `models.provider_fallback_model`, returned
 *   when the model has no FALLBACK_MAP entry
 * @returns Anthropic fallback model
 */
export function getFallbackModel(modelId: ModelId, unmappedFallback: ModelId): ModelId {
  // Anthropic models fallback to themselves
  if (getModelProvider(modelId) === 'anthropic') {
    return modelId as AnthropicModel;
  }

  return FALLBACK_MAP[modelId] || unmappedFallback;
}

/**
 * Get all available models (across all enabled providers)
 *
 * @param enabledProviders Set of enabled provider names
 * @returns List of available model IDs
 */
export function getAvailableModels(enabledProviders: Set<ModelProvider>): ModelId[] {
  return Object.entries(MODEL_CAPABILITIES)
    .filter(([id, capability]) => !(id in MODEL_DEPRECATIONS) && !capability.displayName.includes('(deprecated)') && isProviderEnabled(capability.provider, enabledProviders))
    .map(([id]) => id as ModelId);
}
