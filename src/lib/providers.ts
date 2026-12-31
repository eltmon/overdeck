/**
 * Provider Configuration
 *
 * Defines LLM providers that Overdeck launches through Claude Code directly
 * or through local Anthropic-compatible sidecars such as CLIProxyAPI.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { GROK_BUILD_MODELS, type ModelId, type GrokModel } from './settings.js';
import type { RuntimeName } from './runtimes/types.js';
import { getPiFamilyProfile } from './runtimes/pi-family.js';
import { gatewayProviderId, isGatewayModel, parseGatewayModel } from './fleet/gateway-model-id.js';
import { getOpenAICompatibleProxyBaseUrl } from './openai-compatible-proxy.js';
import { MODEL_DEPRECATIONS } from './model-capabilities.js';
import { launchModelId } from './model-retirements.js';

export type ProviderName = 'anthropic' | 'kimi' | 'openai' | 'google' | 'minimax' | 'zai' | 'mimo' | 'openrouter' | 'nous' | 'dashscope' | 'xai' | 'groq' | 'cerebras' | 'mistral' | 'quantumllama' | 'meta' | 'opencode' | 'opencode-go' | 'grok' | 'ollama' | 'custom';

/**
 * Provider configuration
 */
/**
 * Auth type for direct providers:
 * - static: Use a long-lived API key passed via ANTHROPIC_AUTH_TOKEN (default)
 * - credential-file: Use apiKeyHelper to read a fresh token from a credential file.
 *   Used for providers like Kimi Code Plan whose JWT tokens expire every ~15 minutes.
 */
export type ProviderAuthType = 'static' | 'credential-file';

export interface ProviderConfig {
  name: ProviderName;
  displayName: string;
  compatibility: 'direct';
  defaultHarness: RuntimeName;
  baseUrl?: string; // For direct providers
  authType?: ProviderAuthType; // Defaults to 'static'
  credentialFile?: string; // Path to credential file (for 'credential-file' auth)
  credentialHelper?: string; // Script that reads credential file and prints token
  models: (ModelId | string)[];
  haikuModel?: string; // Model to use as haiku substitute (for non-Anthropic providers)
  tierModels?: {
    opus?: string;
    sonnet?: string;
    haiku?: string;
  };
  tested: boolean; // Whether compatibility has been verified
  description: string;
}

/**
 * All provider configurations
 */
export const KIMI_CODING_BASE_URL = 'https://api.kimi.com/coding';
export const KIMI_PLATFORM_BASE_URL = 'https://api.moonshot.ai/anthropic';

export function getKimiAnthropicBaseUrl(apiKey: string): string {
  return apiKey.trim().startsWith('sk-kimi-')
    ? KIMI_CODING_BASE_URL
    : KIMI_PLATFORM_BASE_URL;
}

/** Platform-endpoint ids for models whose coding-endpoint id is shorter. */
export const KIMI_PLATFORM_MODEL_IDS: Readonly<Record<string, string>> = {
  'k3.1-pro': 'kimi-k3.1-pro',
  'k3.1-pro-highspeed': 'kimi-k3.1-pro-highspeed',
  'k3.2-flash': 'kimi-k3.2-flash',
};

/** Translate a Kimi model id to the id the selected Anthropic-compatible endpoint expects. */
export function resolveKimiModelForEndpoint(model: string, baseUrl: string): string {
  const endpoint = baseUrl.replace(/\/$/, '');
  if (endpoint === KIMI_PLATFORM_BASE_URL) return KIMI_PLATFORM_MODEL_IDS[model] ?? model;
  if (endpoint !== KIMI_CODING_BASE_URL) return model;
  return model === 'k3' ? 'k3-256k' : model;
}

export const PROVIDERS: Record<ProviderName, ProviderConfig> = {
  opencode: {
    name: 'opencode', displayName: 'OpenCode Zen', compatibility: 'direct',
    defaultHarness: 'opencode', models: [], tested: false,
    description: 'OpenCode Zen models through the persistent OpenCode ACP runtime. Sign in with opencode auth login.',
  },
  'opencode-go': {
    name: 'opencode-go', displayName: 'OpenCode Go', compatibility: 'direct',
    defaultHarness: 'opencode', models: [], tested: false,
    description: 'OpenCode Go subscription models through the persistent OpenCode ACP runtime. Sign in with opencode auth login.',
  },
  grok: {
    name: 'grok', displayName: 'Grok Build', compatibility: 'direct',
    defaultHarness: 'grok', models: [...GROK_BUILD_MODELS], tested: false,
    description: 'Grok Build models through the persistent grok ACP runtime. Sign in with grok login.',
  },
  meta: {
    name: 'meta', displayName: 'Meta (Muse)', compatibility: 'direct',
    defaultHarness: 'muse',
    models: ['muse-wonder-1.0', 'muse-spark-1.3', 'muse-spark-1.3-contributor', 'muse-ember-1.0', 'muse-ember-1.1', 'muse-wonder-full-1.0'],
    tested: false,
    description: 'Muse Code with Muse Wonder, Muse Spark, Muse Ember or Muse Wonder Full; Spark Contributor pricing permits training on submitted content, and Wonder Full is a Muse Code-only subscription model with no per-token price.',
  },
  anthropic: {
    name: 'anthropic',
    displayName: 'Anthropic',
    compatibility: 'direct',
    defaultHarness: 'claude-code',
    models: ['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5'],
    tested: true,
    description: 'Native Claude API',
  },

  kimi: {
    name: 'kimi',
    displayName: 'Kimi (Moonshot AI)',
    compatibility: 'direct',
    // Not ohmypi (PAN-2102). omp v16.1.16 renamed Kimi's provider (kimi-coding
    // → kimi-code), changed its model ids (kimi-k2.7-code → kimi-for-coding),
    // and switched it to OAuth, so omp can no longer launch a Kimi work agent
    // — it exits immediately and the tmux session orphans.
    // PAN-1837 wi7b: flipped from 'claude-code' to 'kimi-code' — the native
    // Kimi Code CLI harness, proven end-to-end (wi14-e2e: real spawn, kickoff
    // + mid-session delivery, session/cost resolution, no fallback, all live
    // against the installed 0.29.2 binary). An operator's providerHarnesses.kimi
    // config override (e.g. 'acp' or 'claude-code') still wins over this
    // built-in default (harness-resolve.ts:80-83).
    defaultHarness: 'kimi-code',
    // PAN-1837: the native kimi-code harness resolves its own model aliases
    // under the installed CLI's config.toml, which are namespaced
    // `kimi-code/<alias>` (verified against the installed 0.29.2 binary's
    // `kimi provider list --json`) — a DIFFERENT id space than the bare
    // claude-code-routed ids above. Both must be registered here so
    // getProviderForModelSync resolves either shape to this provider.
    // The whole K2 generation (kimi-k2 to kimi-k2.7-code) is retired
    // (RETIRED_MODELS). Its ids stay in MODEL_DEPRECATIONS and in
    // getProviderForModel so old configs migrate and historical cost lookups
    // still resolve.
    // k3.2-flash runs on Claude Code only: the installed CLI does not list it
    // (canUseHarness denies it on kimi-code and acp, PAN-8044 CP-1).
    models: [
      'k3.1-pro', 'k3.1-pro-highspeed', 'k3.2-flash', 'k3', 'k3[1m]',
      'kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed',
      'kimi-code/k3', 'kimi-code/k3-256k', 'kimi-code/kimi-for-coding', 'kimi-code/kimi-for-coding-highspeed',
    ],
    tierModels: { opus: 'k3.1-pro', sonnet: 'k3.1-pro', haiku: 'k3.2-flash' },
    tested: true,
    description: 'Route directly to Kimi Anthropic-compatible endpoints via claude-code; sk-kimi-* keys use the coding endpoint, platform keys use Moonshot.',
  },

  openai: {
    name: 'openai',
    displayName: 'OpenAI',
    compatibility: 'direct',
    defaultHarness: 'codex',
    models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol[372k]', 'gpt-5.6-terra[372k]', 'gpt-5.6-luna[372k]', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-rosalind', 'gpt-6-astra-law', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'],
    tierModels: { opus: 'gpt-6.2-sol', sonnet: 'gpt-6.1-terra', haiku: 'gpt-6-luna' },
    tested: true,
    description: 'First-party Codex CLI harness (default) using ChatGPT-subscription or API-key auth. The local CLIProxyAPI sidecar remains a legacy alternate for routing GPT models into claude-code.',
  },

  google: {
    name: 'google',
    displayName: 'Google (Gemini)',
    compatibility: 'direct',
    defaultHarness: 'antigravity',
    models: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite'],
    tierModels: { opus: 'gemini-4-neon', sonnet: 'gemini-4-carbon', haiku: 'gemini-4-hydrogen' },
    tested: true,
    description: 'Antigravity ACP runtime (agy acp), signed in with agy login. No other harness runs Gemini models.',
  },

  minimax: {
    name: 'minimax',
    displayName: 'MiniMax',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: 'https://api.minimax.io/anthropic',
    authType: 'static',
    models: ['minimax-m2.7', 'minimax-m2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M4-Highspeed'],
    haikuModel: 'MiniMax-M3.1-Flash',
    tierModels: { opus: 'MiniMax-M4', sonnet: 'MiniMax-M3.1-Flash', haiku: 'MiniMax-M3.1-Flash' },
    tested: true,
    description: 'Route directly to MiniMax Anthropic-compatible endpoint using MINIMAX_API_KEY.',
  },

  zai: {
    name: 'zai',
    displayName: 'Z.AI',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: 'https://api.z.ai/api/anthropic',
    authType: 'static',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2', 'glm-5.1'],
    haikuModel: 'glm-5.3-flash',
    tierModels: { opus: 'glm-5.4', sonnet: 'glm-5.4', haiku: 'glm-5.3-flash' },
    tested: true,
    description: 'Route directly to Z.AI Anthropic-compatible endpoint using ZHIPU_API_KEY.',
  },

  mimo: {
    name: 'mimo',
    displayName: 'Xiaomi MiMo',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: 'https://token-plan-sgp.xiaomimimo.com/anthropic',
    authType: 'static',
    models: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
    haikuModel: 'mimo-v2.6-flash',
    tierModels: { opus: 'mimo-v2.6-pro', sonnet: 'mimo-v2.6-pro', haiku: 'mimo-v2.6-flash' },
    tested: true,
    description: 'Route directly to Xiaomi MiMo Anthropic-compatible endpoint using MIMO_API_KEY.',
  },

  openrouter: {
    name: 'openrouter',
    displayName: 'OpenRouter',
    compatibility: 'direct',
    defaultHarness: 'pi',
    // Claude Code appends /v1/messages to ANTHROPIC_BASE_URL, so this must NOT
    // end in /v1 — 'https://openrouter.ai/api/v1' produced /api/v1/v1/messages
    // 404s that surfaced as "model may not exist". Pi ignores this var (it
    // auths via OPENROUTER_API_KEY through its own provider registry).
    baseUrl: 'https://openrouter.ai/api',
    authType: 'static',
    models: [], // Dynamic models fetched from OpenRouter API; IDs contain '/'
    tested: true,
    description: 'Route directly to OpenRouter Anthropic-compatible endpoint; slash-containing model IDs pass through unchanged.',
  },

  nous: {
    name: 'nous',
    displayName: 'Nous Portal',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: getOpenAICompatibleProxyBaseUrl('nous'),
    authType: 'static',
    models: ['qwen/qwen3.6-plus'],
    haikuModel: 'qwen/qwen3.6-plus',
    tierModels: { opus: 'qwen/qwen3.6-plus', sonnet: 'qwen/qwen3.6-plus', haiku: 'qwen/qwen3.6-plus' },
    tested: true,
    description: "Route Nous Portal OpenAI-compatible models through Overdeck's local Anthropic-compatible adapter using NOUS_API_KEY.",
  },

  dashscope: {
    name: 'dashscope',
    displayName: 'Alibaba DashScope',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: getOpenAICompatibleProxyBaseUrl('dashscope'),
    authType: 'static',
    models: ['qwen3.7-plus', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.8-max', 'qwen4-max'],
    haikuModel: 'qwen3.8-flash',
    tierModels: { opus: 'qwen4-max', sonnet: 'qwen3.7-plus', haiku: 'qwen3.8-flash' },
    tested: false,
    description: "Route Alibaba DashScope Qwen models through Overdeck's local Anthropic-compatible adapter using DASHSCOPE_API_KEY against the Singapore intl endpoint (ap-southeast-1).",
  },

  xai: {
    name: 'xai',
    displayName: 'xAI (Grok)',
    compatibility: 'direct',
    defaultHarness: 'pi',
    baseUrl: 'https://api.x.ai/v1',
    authType: 'static',
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'] as GrokModel[],
    tierModels: { opus: 'grok-4.7', sonnet: 'grok-4.7', haiku: 'grok-4.7' },
    tested: false,
    description: 'Route directly to xAI Anthropic-compatible endpoint using XAI_API_KEY. Default model: grok-4.7 (500K context, $2/M in, $6/M out).',
  },

  groq: {
    name: 'groq',
    displayName: 'Groq',
    compatibility: 'direct',
    defaultHarness: 'pi',
    authType: 'static',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    haikuModel: 'openai/gpt-oss-20b',
    tierModels: { opus: 'openai/gpt-oss-120b', sonnet: 'openai/gpt-oss-120b', haiku: 'openai/gpt-oss-20b' },
    tested: false,
    description: 'Route via omp using GROQ_API_KEY. Ultra-low-latency inference on open-weight models.',
  },

  cerebras: {
    name: 'cerebras',
    displayName: 'Cerebras',
    compatibility: 'direct',
    defaultHarness: 'pi',
    authType: 'static',
    models: ['gpt-oss-120b', 'qwen-3.8-27b', 'inkling-2-small'],
    haikuModel: 'gpt-oss-120b',
    tierModels: { opus: 'gpt-oss-120b', sonnet: 'gpt-oss-120b', haiku: 'gpt-oss-120b' },
    tested: false,
    description: 'Route via omp using CEREBRAS_API_KEY. Hardware-accelerated inference on Cerebras wafer-scale chips.',
  },

  mistral: {
    name: 'mistral',
    displayName: 'Mistral AI',
    compatibility: 'direct',
    defaultHarness: 'pi',
    authType: 'static',
    models: ['mistral-large-latest', 'mistral-small-latest', 'mistral-large-4-0', 'mistral-5-flash', 'mistral-5-nano'],
    haikuModel: 'mistral-small-latest',
    tierModels: { opus: 'mistral-large-latest', sonnet: 'mistral-large-latest', haiku: 'mistral-small-latest' },
    tested: false,
    description: 'Route via omp using MISTRAL_API_KEY.',
  },

  quantumllama: {
    name: 'quantumllama',
    displayName: 'QuantumLlama',
    compatibility: 'direct',
    defaultHarness: 'claude-code',
    baseUrl: 'https://api.quantumllama.ai/v1',
    authType: 'static',
    models: ['ql-reason-70b', 'ql-swift-8b', 'ql-nano-1b'],
    haikuModel: 'ql-nano-1b',
    tierModels: { opus: 'ql-reason-70b', sonnet: 'ql-swift-8b', haiku: 'ql-nano-1b' },
    tested: false,
    description: 'Route directly to the QuantumLlama Anthropic-compatible endpoint using QUANTUMLLAMA_API_KEY. Synthetic benchmark provider (PAN-3252); no live endpoint exists.',
  },
  ollama: {
    name: 'ollama',
    displayName: 'Ollama (local)',
    compatibility: 'direct',
    defaultHarness: 'claude-code',
    // No /v1: Claude Code appends /v1/messages to ANTHROPIC_BASE_URL itself.
    baseUrl: 'http://localhost:11434',
    authType: 'static',
    // Dynamic: any tag the local server has pulled, addressed as ollama:<tag>.
    models: [],
    tested: true,
    description: 'Local models served by Ollama (>= 0.14, Anthropic Messages API) on the claude-code harness. Model ids are ollama:<tag>.',
  },
  custom: {
    name: 'custom',
    displayName: 'Custom gateway',
    compatibility: 'direct',
    defaultHarness: 'pi',
    authType: 'static',
    // Dynamic: the models of each models.providers.custom entry, addressed as custom:<name>/<model id>.
    models: [],
    tested: true,
    description: 'Named OpenAI-compatible gateways from models.providers.custom (PAN-8204). Model ids are custom:<name>/<model id>.',
  },
};

/**
 * PAN-1837: the native kimi-code CLI's own model catalog (verified via `kimi
 * provider list --json` against the installed 0.29.2 binary) is a smaller,
 * DIFFERENT id space than the claude-code-routed Kimi ids in
 * PROVIDERS.kimi.models — it exposes only kimi-code/k3, kimi-code/k3-256k,
 * kimi-code/kimi-for-coding, and kimi-code/kimi-for-coding-highspeed. Since
 * wi7b flipped the built-in default to kimi-code, an existing role/config
 * pinned to a bare claude-code-routed id (e.g. `kimi-k2.6`) now resolves to
 * kimi-code but `kimi -m kimi-k2.6` fails — the native binary has never heard
 * of that id.
 *
 * Only remap ids with a defensible 1:1 native correspondence. Reviewed
 * against `kimi provider list --json`: kimi-code/k3 reports
 * maxContextSize=1048576 (matches the claude-routed k3[1m] alias's 1M
 * context), kimi-code/k3-256k reports maxContextSize=262144 (matches the
 * claude-routed k3 alias's 256K context) — so the context tiers, not the
 * bare-string similarity, decide the mapping. kimi-code/k3.1-pro and
 * kimi-code/k3.1-pro-highspeed report maxContextSize=1048576 (kimi 2.0.2,
 * 2026-11-02); K3.1 has one context tier, so each bare id maps to its
 * same-named alias.
 *
 * This table must stay in sync with KIMI_ACP_MODEL_IDS in src/lib/acp/kimi.ts.
 * Both translate a claude-code-routed id into the same CLI catalog, because
 * `acp` and `kimi-code` drive the same `kimi` binary — an id that one accepts
 * and the other rejects is a bug, not a harness difference.
 */
const KIMI_LEGACY_MODEL_TO_NATIVE_ALIAS: Record<string, string> = {
  'k3.1-pro': 'kimi-code/k3.1-pro',
  'k3.1-pro-highspeed': 'kimi-code/k3.1-pro-highspeed',
  'k3': 'kimi-code/k3-256k',
  'k3[1m]': 'kimi-code/k3',
};

/**
 * Resolve a model id to what the kimi-code CLI's `-m` flag will actually
 * accept. Already-native `kimi-code/<alias>` ids pass through unchanged.
 * Legacy claude-code-routed ids with a defensible native counterpart
 * (KIMI_LEGACY_MODEL_TO_NATIVE_ALIAS) are remapped, and a retired K2 id takes
 * the alias of its successor. Any other id, such as k3.2-flash, fails loudly
 * (the PAN-1871 fail-loud-over-silent-wrong-launch rule) instead of guessing
 * an alias the operator never chose.
 */
export function resolveKimiCodeModelAlias(model: string): string {
  if (model.startsWith('kimi-code/')) return model;
  const mapped = KIMI_LEGACY_MODEL_TO_NATIVE_ALIAS[launchModelId(model)];
  if (mapped) return mapped;
  throw new Error(
    `Model "${model}" has no native kimi-code CLI equivalent — the installed binary's catalog only exposes `
    + `kimi-code/k3.1-pro, kimi-code/k3.1-pro-highspeed, kimi-code/k3, kimi-code/k3-256k, kimi-code/kimi-for-coding, `
    + `and kimi-code/kimi-for-coding-highspeed. `
    + `Pick one of those models, or set providerHarnesses.kimi to 'claude-code' in config.yaml to keep using "${model}".`,
  );
}

export function getBuiltInDefaultHarness(provider: ProviderName | string): RuntimeName {
  if (provider in PROVIDERS) {
    return PROVIDERS[provider as ProviderName].defaultHarness;
  }
  return 'claude-code';
}

export class UnknownModelError extends Error {
  constructor(modelId: string, suggestion?: string) {
    super(`Unknown model "${modelId}".${suggestion ? ` Did you mean "${suggestion}"?` : ''}`);
    this.name = 'UnknownModelError';
  }
}

function knownModelIds(): string[] {
  return Array.from(new Set([
    ...Object.values(PROVIDERS).flatMap((provider) => provider.models.map(String)),
    ...Object.keys(MODEL_DEPRECATIONS),
    ...Object.values(MODEL_DEPRECATIONS).map(String),
  ]));
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  const current = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[b.length];
}

function nearestKnownModelId(modelId: string): string | undefined {
  const normalizedInput = modelId.toLowerCase();
  const compactInput = normalizedInput.replace(/[^a-z0-9]/g, '');
  let best: { model: string; distance: number } | undefined;
  for (const candidate of knownModelIds()) {
    const normalizedCandidate = candidate.toLowerCase();
    const distance = Math.min(
      editDistance(normalizedInput, normalizedCandidate),
      editDistance(compactInput, normalizedCandidate.replace(/[^a-z0-9]/g, '')),
    );
    if (!best || distance < best.distance) {
      best = { model: candidate, distance };
    }
  }
  if (!best) return undefined;
  return best.distance <= Math.max(2, Math.floor(modelId.length / 3)) ? best.model : undefined;
}

/**
 * Get provider for a given model ID
 */
export function getProviderForModel(modelId: ModelId | string): ProviderConfig {
  // First, before every other branch: an Ollama tag can contain '/' (hf.co/... pulls)
  // and would otherwise be read as an OpenRouter id by the slash catch-all below.
  if (modelId.startsWith('ollama:')) return PROVIDERS.ollama;
  if (isGatewayModel(modelId)) return PROVIDERS.custom;
  if (PROVIDERS.meta.models.includes(modelId)) return PROVIDERS.meta;
  // OpenRouter model IDs always contain '/' (e.g. 'qwen/qwen3.6-plus:free'),
  // except for explicitly supported slash-delimited providers such as Nous Portal.
  if (['qwen/qwen3.6-plus'].includes(modelId)) {
    return PROVIDERS.nous;
  }
  // Groq-native ids carry a vendor prefix (`openai/`, `qwen/`) (console.groq.com/docs/models);
  // carve them out before the slash-delimited OpenRouter catch-all.
  if (['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'].includes(modelId)) {
    return PROVIDERS.groq;
  }
  if (['qwen3.7-plus', 'qwen3.8-flash', 'qwen3-max', 'qwen3-coder-plus', 'qwen3-plus', 'qwen3.7-max', 'qwen3.8-max', 'qwen4-max'].includes(modelId)) {
    return PROVIDERS.dashscope;
  }
  // PAN-1837: native kimi-code CLI model aliases are namespaced `kimi-code/<alias>`
  // (its own config.toml provider-prefixing, not an OpenRouter id) — carve out
  // before the generic slash-delimited catch-all below.
  if (modelId.startsWith('opencode/')) return PROVIDERS.opencode;
  if (modelId.startsWith('opencode-go/')) return PROVIDERS['opencode-go'];
  if (modelId.startsWith('grok/')) return PROVIDERS.grok;
  if (modelId.startsWith('kimi-code/')) {
    return PROVIDERS.kimi;
  }
  if (modelId.includes('/')) {
    return PROVIDERS.openrouter;
  }

  // Check Anthropic models
  if (['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-haiku-5-5', 'claude-haiku-4-5'].includes(modelId)) {
    return PROVIDERS.anthropic;
  }

  // Check OpenAI models — supported set + retired IDs (still routed so the
  // deprecation-migration path can fire warnings before remap).
  if (['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-rosalind', 'gpt-6-astra-law', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol[372k]', 'gpt-5.6-terra[372k]', 'gpt-5.6-luna[372k]', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2', 'gpt-5.5-pro', 'gpt-5.4-pro', 'o3', 'o4-mini', 'o3-deep-research', 'gpt-4o', 'gpt-4o-mini'].includes(modelId)) {
    return PROVIDERS.openai;
  }

  // Check Google models
  if (['gemini-4-argon', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'].includes(modelId)) {
    return PROVIDERS.google;
  }

  // Check MiniMax models
  if (['minimax-m2.7', 'minimax-m2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M4-Highspeed'].includes(modelId)) {
    return PROVIDERS.minimax;
  }

  // Check Kimi models — supported set + retired K2-generation ids
  // (still routed so the deprecation-migration path can fire before remap).
  if (['k3.1-pro', 'k3.1-pro-highspeed', 'k3.2-flash', 'k3', 'k3-256k', 'k3[1m]', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5', 'kimi-k2', 'K2.6-code-preview'].includes(modelId)) {
    return PROVIDERS.kimi;
  }

  // Check xAI models
  if (['grok-build-0.1', 'grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'].includes(modelId)) {
    return PROVIDERS.xai;
  }

  // Check Z.AI models
  if (['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2', 'glm-5.1', 'glm-4.7', 'glm-4.7-flash'].includes(modelId)) {
    return PROVIDERS.zai;
  }

  // Check MiMo models
  if (['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed', 'mimo-v2.5-pro', 'mimo-v2.5'].includes(modelId)) {
    return PROVIDERS.mimo;
  }

  // Check Groq models
  if (['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen-qwq-32b', 'gemma2-9b-it'].includes(modelId)) {
    return PROVIDERS.groq;
  }

  // Check Cerebras models
  if (['gpt-oss-120b', 'qwen-3.8-27b', 'inkling-2-small', 'llama3.3-70b', 'llama-3.3-70b', 'llama3.1-70b', 'llama3.1-8b'].includes(modelId)) {
    return PROVIDERS.cerebras;
  }

  // Check Mistral models
  if (['mistral-large-latest', 'mistral-small-latest', 'codestral-latest', 'mistral-large-4-0', 'mistral-5-flash', 'mistral-5-nano'].includes(modelId)) {
    return PROVIDERS.mistral;
  }

  // Check QuantumLlama models (synthetic benchmark provider, PAN-3252)
  if (['ql-reason-70b', 'ql-swift-8b', 'ql-nano-1b'].includes(modelId)) {
    return PROVIDERS.quantumllama;
  }

  throw new UnknownModelError(String(modelId), nearestKnownModelId(String(modelId)));
}

/**
 * Get environment variables for spawning agent with specific provider.
 *
 * `harness` is optional and defaults to preserving the pre-PAN-1837 behavior
 * for every existing caller. When harness === 'kimi-code', the Kimi
 * Anthropic-compatibility shim (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN /
 * KIMI_API_KEY) is skipped entirely: native Kimi Code auth is host-owned via
 * `kimi login` / ~/.kimi-code/config.toml, and leaking these vars into the
 * native binary's env would risk silently redirecting or breaking its auth.
 */
export function getProviderEnv(
  provider: ProviderConfig,
  apiKey: string,
  harness?: RuntimeName,
): Record<string, string> {
  if (provider.name === 'openai') {
    // OpenAI never receives provider-native or Anthropic token env here.
    // getProviderEnvForModel routes subscription launches through CLIProxy and
    // rejects API-key launches before env construction.
    return {};
  }

  const isKimiCode = provider.name === 'kimi' && harness === 'kimi-code';

  const env: Record<string, string> = {};

  if (!isKimiCode) {
    if (provider.name === 'kimi') {
      env.ANTHROPIC_BASE_URL = getKimiAnthropicBaseUrl(apiKey);
    } else if (provider.baseUrl) {
      env.ANTHROPIC_BASE_URL = provider.baseUrl;
    }
  }

  if (provider.name !== 'anthropic' && !isKimiCode) {
    if (provider.authType === 'credential-file') {
      // Credential-file providers use apiKeyHelper for dynamic token refresh.
      // We still need an initial ANTHROPIC_AUTH_TOKEN for the first request,
      // but apiKeyHelper (configured via setupCredentialFileAuth) will keep it fresh.
      env.ANTHROPIC_AUTH_TOKEN = apiKey;
      // Refresh token every 60 seconds (kimi-cli refreshes credential file automatically)
      env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS = '60000';
    } else {
      // Static providers use a long-lived API key
      env.ANTHROPIC_AUTH_TOKEN = apiKey;
    }
  }

  // Pi-native provider env vars so the Pi harness can authenticate directly
  // when driving non-Anthropic models (Pi has its own provider registry).
  // Native kimi-code ignores this var (auth is host-owned), so it's skipped too.
  if (provider.name === 'kimi' && !isKimiCode) {
    env.KIMI_API_KEY = apiKey;
  } else if (provider.name === 'minimax') {
    env.MINIMAX_API_KEY = apiKey;
  } else if (provider.name === 'zai') {
    env.ZAI_API_KEY = apiKey;
  } else if (provider.name === 'mimo') {
    env.MIMO_API_KEY = apiKey;
    // MiMo keys are token-plan SGP keys; pi's xiaomi-token-plan-sgp provider reads this name (PAN-5212).
    env.XIAOMI_TOKEN_PLAN_SGP_API_KEY = apiKey;
  } else if (provider.name === 'openrouter') {
    env.OPENROUTER_API_KEY = apiKey;
  } else if (provider.name === 'nous') {
    env.NOUS_API_KEY = apiKey;
  } else if (provider.name === 'dashscope') {
    env.DASHSCOPE_API_KEY = apiKey;
  } else if (provider.name === 'google') {
    env.GEMINI_API_KEY = apiKey;
  } else if (provider.name === 'xai') {
    env.XAI_API_KEY = apiKey;
  } else if (provider.name === 'groq') {
    env.GROQ_API_KEY = apiKey;
  } else if (provider.name === 'cerebras') {
    env.CEREBRAS_API_KEY = apiKey;
  } else if (provider.name === 'mistral') {
    env.MISTRAL_API_KEY = apiKey;
  } else if (provider.name === 'quantumllama') {
    env.QUANTUMLLAMA_API_KEY = apiKey;
  }

  // MiniMax, Z.AI, and MiMo recommend longer timeouts
  if (provider.name === 'minimax' || provider.name === 'zai' || provider.name === 'mimo') {
    env.API_TIMEOUT_MS = '300000';
  }

  // Non-Anthropic providers don't support claude-haiku-4-5-20251001.
  // Tell Claude Code to use the provider's small/fast model instead
  // for Explore agents and other haiku-dependent features. These are all
  // Claude Code subagent-routing concepts (Explorer/Plan/general-purpose) —
  // meaningless to the native kimi-code binary, so skip them too.
  if (provider.haikuModel && !isKimiCode) {
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = provider.haikuModel;
  }

  // Inject subagent model env vars so Claude Code spawns subagents
  // (Explorer, Plan, general-purpose) with model IDs the provider knows.
  if (provider.tierModels && !isKimiCode) {
    if (provider.tierModels.opus) {
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = provider.tierModels.opus;
    }
    if (provider.tierModels.sonnet) {
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = provider.tierModels.sonnet;
    }
    if (provider.tierModels.haiku) {
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = provider.tierModels.haiku;
      env.ANTHROPIC_SMALL_FAST_MODEL = provider.tierModels.haiku;
      env.CLAUDE_CODE_SUBAGENT_MODEL = provider.tierModels.haiku;
    }
  }

  if (provider.name === 'kimi' && !isKimiCode) {
    for (const key of [
      'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ]) {
      if (env[key]) env[key] = resolveKimiModelForEndpoint(env[key], env.ANTHROPIC_BASE_URL);
    }
  }
  return env;
}

/**
 * For credential-file providers (e.g. Kimi Code Plan), configure Claude Code's
 * apiKeyHelper in the workspace settings so tokens are refreshed dynamically.
 *
 * This writes to .claude/settings.local.json in the workspace directory.
 * Must be called before spawning the agent.
 */
export function setupCredentialFileAuth(provider: ProviderConfig, workspacePath: string): void {
  if (provider.authType !== 'credential-file' || !provider.credentialHelper) return;

  const helperPath = provider.credentialHelper.replace('~', process.env.HOME || '');
  const claudeDir = join(workspacePath, '.claude');
  const settingsPath = join(claudeDir, 'settings.local.json');

  if (!existsSync(claudeDir)) {
    mkdirSync(claudeDir, { recursive: true });
  }

  // Read existing settings or start fresh
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    } catch { /* start fresh */ }
  }

  // Set the apiKeyHelper to our token reader script
  settings.apiKeyHelper = helperPath;

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Clear credential-file auth from workspace settings.
 *
 * When switching from a credential-file provider (e.g. Kimi) to a static/plan-based
 * provider (e.g. Anthropic), the apiKeyHelper must be removed from
 * .claude/settings.local.json. Otherwise Claude Code will keep using the stale
 * token helper and fail with "Invalid API key".
 */
export function clearCredentialFileAuth(workspacePath: string): void {
  const settingsPath = join(workspacePath, '.claude', 'settings.local.json');
  if (!existsSync(settingsPath)) return;

  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    if (!settings.apiKeyHelper) return; // Nothing to clear

    delete settings.apiKeyHelper;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  } catch { /* non-fatal */ }
}

// ─── Effect API ───────────────────────────────────────────────────────────────

/**
 * Map a Overdeck provider to the Pi harness's provider name for that
 * vendor. Pi resolves bare model ids against its own registry order, which
 * can pick the wrong provider entirely — e.g. bare `kimi-k2.6` resolves to
 * `moonshotai` (no API key configured) instead of `kimi-coding`, leaving the
 * agent alive but unable to complete any prompt (PAN-1799 follow-up). Pi
 * sessions rely on the user's own Pi auth (`~/.pi/agent/auth.json`); we only
 * constrain WHICH Pi provider is used — we never inject keys.
 */
export function piProviderForModel(modelId: string): string | undefined {
  const provider = getProviderForModel(modelId).name;
  switch (provider) {
    case 'openai':
      return 'openai-codex';
    case 'anthropic':
      return 'anthropic';
    case 'google':
      return 'google';
    case 'minimax':
      return 'minimax';
    case 'zai':
      return 'zai';
    case 'kimi':
      return 'kimi-coding';
    case 'mimo':
      return 'xiaomi';
    case 'xai':
      return 'xai';
    case 'dashscope':
      // Not in omp's or pi's bundled catalog — provisioned into the user
      // registry (models.json) by ohmypi-models.ts / pi-models.ts at spawn.
      return 'dashscope';
    // PAN-5212: these ids must carry their provider. OpenRouter and Groq ids
    // contain a vendor segment (`openai/gpt-oss-20b`) that pi and omp bind as
    // the provider; `gpt-oss-120b` alone is offered by several providers.
    case 'openrouter':
      return 'openrouter';
    case 'groq':
      return 'groq';
    case 'cerebras':
      return 'cerebras';
    case 'mistral':
      return 'mistral';
    default:
      return undefined;
  }
}

/**
 * Provider-qualify a model id for Pi (`kimi-coding/kimi-k2.6`). Returns the
 * bare id unchanged when no Pi provider mapping exists.
 */
export function qualifyPiModel(modelId: string, harness?: string): string {
  // The input is always an Overdeck model id, never a pi-qualified one. A
  // slash does not mean qualified: OpenRouter (`vendor/model`), Groq
  // (`openai/gpt-oss-120b`) and Nous (`qwen/qwen3.6-plus`) ids carry a vendor
  // segment that pi and omp would read as the provider (verified: bare
  // `openai/gpt-oss-20b` binds groq on both, PAN-5212), so every id gets its
  // pi provider in front.
  const gateway = parseGatewayModel(modelId);
  if (gateway) return `${gatewayProviderId(gateway.gateway)}/${gateway.modelId}`;
  const piProvider = piFamilyProviderForModel(modelId, harness);
  return piProvider ? `${piProvider}/${modelId}` : modelId;
}

/**
 * The pi-family provider id for an Overdeck model on `harness`: the harness
 * profile's override first (pi: MiMo token-plan, Nous), else the shared map.
 */
export function piFamilyProviderForModel(modelId: string, harness?: string): string | undefined {
  const override = getPiFamilyProfile(harness).providerOverrides[getProviderForModel(modelId).name];
  return override ?? piProviderForModel(modelId);
}
