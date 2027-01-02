import { getHarnessBehavior } from '@overdeck/contracts';
import { readFileSync, existsSync } from 'fs';
import type {
  AnthropicModel, DashScopeModel, GoogleModel, GrokModel, KimiModel, MimoModel, MiniMaxModel, ModelId, NousModel,
  OpenAIModel, QuantumLlamaModel,
} from './model-ids.js';
import { SETTINGS_FILE } from './paths.js';

export * from './model-ids.js';

// Specialist agent types
export interface SpecialistModels {
  review_agent: ModelId;
  test_agent: ModelId;
  merge_agent: ModelId;
}

// All model configuration
export interface ModelsConfig {
  specialists: SpecialistModels;
  status_review: ModelId;
}

// API keys for external providers
export interface ApiKeysConfig {
  openai?: string;
  google?: string;
  kimi?: string;
  minimax?: string;
  mimo?: string;
  nous?: string;
  dashscope?: string;
  xai?: string;
  quantumllama?: string;
}

// Complete settings structure
export interface SettingsConfig {
  models: ModelsConfig;
  api_keys: ApiKeysConfig;
}

// Default settings - match optimal defaults from settings-api.ts
const DEFAULT_SETTINGS: SettingsConfig = {
  models: {
    specialists: {
      review_agent: 'claude-opus-4-6',
      test_agent: 'claude-sonnet-5-5',
      merge_agent: 'claude-sonnet-5-5',
    },
    status_review: 'claude-opus-4-6',
  },
  api_keys: {},
};

/**
 * Deep merge utility that recursively merges objects.
 * - Recursively merges nested objects
 * - User values take precedence over defaults
 */
function deepMerge<T extends object>(defaults: T, overrides: Partial<T>): T {
  const result = { ...defaults };

  for (const key of Object.keys(overrides) as (keyof T)[]) {
    const defaultVal = defaults[key];
    const overrideVal = overrides[key];

    // Skip undefined values in overrides
    if (overrideVal === undefined) continue;

    // Deep merge if both values are non-array objects
    if (
      typeof defaultVal === 'object' &&
      defaultVal !== null &&
      !Array.isArray(defaultVal) &&
      typeof overrideVal === 'object' &&
      overrideVal !== null &&
      !Array.isArray(overrideVal)
    ) {
      result[key] = deepMerge(defaultVal, overrideVal as any);
    } else {
      // For primitives or null - override wins
      result[key] = overrideVal as T[keyof T];
    }
  }

  return result;
}

/**
 * Load settings from ~/.overdeck/settings.json
 * Returns default settings if file doesn't exist or is invalid
 * Also loads API keys from environment variables as fallback
 */
export function loadSettings(): SettingsConfig {
  let settings: SettingsConfig;

  if (!existsSync(SETTINGS_FILE)) {
    settings = getDefaultSettings();
  } else {
    try {
      const content = readFileSync(SETTINGS_FILE, 'utf8');
      const parsed = JSON.parse(content) as Partial<SettingsConfig>;
      settings = deepMerge(DEFAULT_SETTINGS, parsed);
    } catch (error) {
      console.error('Warning: Failed to parse settings.json, using defaults');
      settings = getDefaultSettings();
    }
  }

  // Load API keys from environment variables as fallback
  // This allows using ~/.overdeck.env for API keys
  const envApiKeys: ApiKeysConfig = {};
  if (process.env.OPENAI_API_KEY) envApiKeys.openai = process.env.OPENAI_API_KEY;
  if (process.env.GOOGLE_API_KEY) envApiKeys.google = process.env.GOOGLE_API_KEY;
  if (process.env.MINIMAX_API_KEY) envApiKeys.minimax = process.env.MINIMAX_API_KEY;
  if (process.env.KIMI_CODING_API_KEY) envApiKeys.kimi = process.env.KIMI_CODING_API_KEY;
  else if (process.env.KIMI_API_KEY) envApiKeys.kimi = process.env.KIMI_API_KEY;
  if (process.env.MIMO_API_KEY) envApiKeys.mimo = process.env.MIMO_API_KEY;
  if (process.env.NOUS_API_KEY) envApiKeys.nous = process.env.NOUS_API_KEY;
  if (process.env.DASHSCOPE_API_KEY) envApiKeys.dashscope = process.env.DASHSCOPE_API_KEY;
  if (process.env.XAI_API_KEY) envApiKeys.xai = process.env.XAI_API_KEY;
  if (process.env.QUANTUMLLAMA_API_KEY) envApiKeys.quantumllama = process.env.QUANTUMLLAMA_API_KEY;

  // Merge env vars as fallback (settings.json takes precedence)
  settings.api_keys = {
    ...envApiKeys,
    ...settings.api_keys,
  };

  return settings;
}

/**
 * Get a deep copy of the default settings
 */
export function getDefaultSettings(): SettingsConfig {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

/**
 * Get available models for a provider based on configured API keys
 * Returns empty array if provider API key is not configured
 */
export function getAvailableModels(settings: SettingsConfig): {
  anthropic: AnthropicModel[];
  openai: OpenAIModel[];
  google: GoogleModel[];
  kimi: KimiModel[];
  minimax: MiniMaxModel[];
  mimo: MimoModel[];
  nous: NousModel[];
  dashscope: DashScopeModel[];
  xai: GrokModel[];
  quantumllama: QuantumLlamaModel[];
} {
  const anthropicModels: AnthropicModel[] = [
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-fable-5',
    'claude-opus-5-6',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
    'claude-sonnet-5-6',
    'claude-sonnet-5-5',
    'claude-sonnet-5',
    'claude-sonnet-4-6',
    'claude-haiku-5-5',
    'claude-haiku-4-5',
  ];

  const openaiModels: OpenAIModel[] = settings.api_keys.openai
    ? ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol[372k]', 'gpt-5.6-terra[372k]', 'gpt-5.6-luna[372k]', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-rosalind', 'gpt-6-astra-law', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra']
    : [];

  const googleModels: GoogleModel[] = settings.api_keys.google
    ? ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite']
    : [];

  const kimiModels: KimiModel[] = settings.api_keys.kimi
    ? ['k3.1-pro', 'k3.1-pro-highspeed', 'k3.2-flash', 'k3', 'k3[1m]']
    : [];

  const minimaxModels: MiniMaxModel[] = settings.api_keys.minimax
    ? ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'minimax-m2.7', 'minimax-m2.7-highspeed']
    : [];

  const mimoModels: MimoModel[] = settings.api_keys.mimo
    ? ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed']
    : [];

  const nousModels: NousModel[] = settings.api_keys.nous
    ? ['qwen/qwen3.6-plus']
    : [];

  const dashscopeModels: DashScopeModel[] = settings.api_keys.dashscope
    ? ['qwen3.7-plus', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.8-max', 'qwen4-max']
    : [];

  const xaiModels: GrokModel[] = settings.api_keys.xai
    ? ['grok-5-beta', 'grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3']
    : [];

  const quantumllamaModels: QuantumLlamaModel[] = settings.api_keys.quantumllama
    ? ['ql-reason-70b', 'ql-swift-8b', 'ql-nano-1b']
    : [];

  return {
    anthropic: anthropicModels,
    openai: openaiModels,
    google: googleModels,
    kimi: kimiModels,
    minimax: minimaxModels,
    mimo: mimoModels,
    nous: nousModels,
    dashscope: dashscopeModels,
    xai: xaiModels,
    quantumllama: quantumllamaModels,
  };
}

/**
 * Check if a model ID is an Anthropic model
 * Anthropic models can be run directly with `claude` CLI
 */
function isAnthropicModelSync(modelId: ModelId | string): boolean {
  return modelId.startsWith('claude-');
}

/**
 * Get the Claude CLI model flag for an Anthropic model.
 *
 * Every model ID passes through unchanged as its full API ID. The `claude`
 * CLI's short aliases (`opus`, `sonnet`, `haiku`) follow whatever model the
 * installed Claude Code treats as current: 2.1.284 points `sonnet` at Sonnet
 * 5.5 (PAN-4327), 2.1.293 points `haiku` at Haiku 5.5, and `opus` resolves to
 * Opus 5.5. Mapping a configured ID to an alias would launch a different model
 * than the one configured, so no ID maps to an alias. Unknown IDs (a newer
 * release, a dated ID) pass through the same way.
 */
export function getClaudeModelFlag(modelId: ModelId | string): string {
  return modelId;
}

/**
 * Get the command to run an agent with a specific model
 * Always uses 'claude' CLI — non-Anthropic models work via ANTHROPIC_BASE_URL env var
 * pointing to their Anthropic-compatible endpoint.
 */
export function getAgentCommand(modelId: ModelId | string): { command: string; args: string[] } {
  if (isAnthropicModelSync(modelId)) {
    return {
      command: 'claude',
      args: ['--model', getClaudeModelFlag(modelId)],
    };
  }
  if (modelId === 'muse-wonder-1.0' || modelId === 'muse-spark-1.3' || modelId === 'muse-spark-1.3-contributor' || modelId === 'muse-ember-1.0' || modelId === 'muse-ember-1.1' || modelId === 'muse-wonder-full-1.0') {
    return { command: getHarnessBehavior('muse').executableName, args: ['--model', modelId] };
  }
  // Non-Anthropic direct providers: use claude CLI with the model name as-is.
  // The caller must set ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN env vars.
  return {
    command: 'claude',
    args: ['--model', modelId],
  };
}
