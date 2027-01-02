/**
 * Every model id Overdeck knows, by provider. The dashboard page and the phone
 * app type-check this file: import nothing here (settings.ts needs Node).
 */
export type AnthropicModel = 'claude-fable-5-2' | 'claude-fable-5-1' | 'claude-fable-5' | 'claude-opus-5-6' | 'claude-opus-5-5' | 'claude-opus-5' | 'claude-opus-4-8' | 'claude-opus-4-7' | 'claude-opus-4-6' | 'claude-sonnet-5-6' | 'claude-sonnet-5-5' | 'claude-sonnet-5' | 'claude-sonnet-4-6' | 'claude-sonnet-4-5' | 'claude-haiku-5-5' | 'claude-haiku-4-5';
export type OpenAIModel =
  // Supported (Codex CLI catalog, 2026-09-07)
  | 'gpt-6-astra'
  | 'gpt-6-sol'
  | 'gpt-6-luna'
  | 'gpt-6.1-sol'
  | 'gpt-6.1-terra'
  | 'gpt-6.3-astra'
  | 'gpt-6.2-astra'
  | 'gpt-6.2-sol'
  | 'gpt-6-rosalind'
  | 'gpt-6-astra-law'
  | 'gpt-5.6-sol'
  | 'gpt-5.6-terra'
  | 'gpt-5.6-luna'
  // PAN-3388: Overdeck-side long-context variants — same API models, pinned to
  // 372K instead of the 272K billing tier. The launch door strips the suffix.
  | 'gpt-5.6-sol[372k]'
  | 'gpt-5.6-terra[372k]'
  | 'gpt-5.6-luna[372k]'
  | 'gpt-5.5'
  | 'gpt-5.4'
  | 'gpt-5.4-mini'
  | 'gpt-5.3-codex'
  | 'gpt-5.3-codex-spark'
  | 'gpt-5.2'
  // Retired — kept in the type for backward-compat with saved configs and
  // for the deprecation migration in src/lib/model-capabilities.ts. New
  // configs and UI dropdowns must not surface these.
  | 'gpt-5.5-pro'
  | 'gpt-5.4-pro'
  | 'o3'
  | 'o4-mini'
  | 'o3-deep-research'
  | 'gpt-4o'
  | 'gpt-4o-mini';
export type GoogleModel = 'gemini-4-argon' | 'gemini-4-neon' | 'gemini-4-carbon' | 'gemini-4-hydrogen' | 'gemini-helium' | 'gemini-3.8-flash' | 'gemini-3.6-flash' | 'gemini-3.5-flash-lite' | 'gemini-3.1-pro-preview' | 'gemini-3.1-flash-lite' | 'gemini-3.1-flash-lite-preview' | 'gemini-3-pro-preview' | 'gemini-3-flash-preview' | 'gemini-2.5-pro' | 'gemini-2.5-flash';
export type KimiModel = 'k3.1-pro' | 'k3.1-pro-highspeed' | 'k3.2-flash' | 'k3' | 'k3[1m]' | 'kimi-k2.7-code' | 'kimi-k2.6' | 'kimi-k2.5' | 'K2.6-code-preview' | 'kimi-k2'
  | 'kimi-code/k3.1-pro' | 'kimi-code/k3.1-pro-highspeed'
  | 'kimi-code/k3' | 'kimi-code/k3-256k' | 'kimi-code/kimi-for-coding' | 'kimi-code/kimi-for-coding-highspeed';
export type MiniMaxModel = 'minimax-m2.7' | 'minimax-m2.7-highspeed' | 'MiniMax-M3' | 'MiniMax-M3.1-Flash' | 'MiniMax-M4' | 'MiniMax-M4-Highspeed';
export type ZAIModel = 'glm-5.4' | 'glm-5.3' | 'glm-5.3-flash' | 'glm-5.3-flashx' | 'glm-5.2' | 'glm-5.1' | 'glm-4.7' | 'glm-4.7-flash';
// Retired 2026-10-21 (mimo-v2.5-pro, mimo-v2.5) — kept for MODEL_DEPRECATIONS and historical rows.
export type MimoModel = 'mimo-v2.6-pro' | 'mimo-v2.6-flash' | 'mimo-v2.6-pro-ultraspeed' | 'mimo-v2.5-pro' | 'mimo-v2.5';
export type NousModel = 'qwen/qwen3.6-plus';
export type DashScopeModel = 'qwen3.7-plus' | 'qwen3.8-flash' | 'qwen3-max' | 'qwen3-coder-plus' | 'qwen3-plus' | 'qwen3.7-max' | 'qwen3.8-max' | 'qwen4-max';
export type GrokModel = 'grok-build-0.1' | 'grok-5-beta' | 'grok-4.7' | 'grok-4.6' | 'grok-4.5' | 'grok-4.3';
export type GrokBuildModel = 'grok/grok-4.7' | 'grok/grok-4.7-build-fast' | 'grok/grok-4.6' | 'grok/grok-4.5';
export const GROK_BUILD_MODELS: readonly GrokBuildModel[] = ['grok/grok-4.7', 'grok/grok-4.7-build-fast', 'grok/grok-4.6', 'grok/grok-4.5'];
export type GroqModel = 'openai/gpt-oss-120b' | 'openai/gpt-oss-20b' | 'qwen/qwen3.8-27b';
export type CerebrasModel = 'gpt-oss-120b' | 'qwen-3.8-27b' | 'inkling-2-small';
export type MistralModel = 'mistral-large-latest' | 'mistral-small-latest' | 'mistral-large-4-0' | 'mistral-5-flash' | 'mistral-5-nano';
export type QuantumLlamaModel = 'ql-reason-70b' | 'ql-swift-8b' | 'ql-nano-1b';
export type OpenCodeModelId = `opencode/${string}` | `opencode-go/${string}`;
export type MuseModel = 'muse-wonder-1.0' | 'muse-spark-1.3' | 'muse-spark-1.3-contributor' | 'muse-ember-1.0' | 'muse-ember-1.1' | 'muse-wonder-full-1.0';
export type ModelId = OpenCodeModelId | MuseModel | AnthropicModel | OpenAIModel | GoogleModel | KimiModel | MiniMaxModel | ZAIModel | MimoModel | NousModel | DashScopeModel | GrokModel | GrokBuildModel | GroqModel | CerebrasModel | MistralModel | QuantumLlamaModel;
