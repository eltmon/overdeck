import { type LucideIcon, Gem, Sparkles, Zap, FlaskConical, Layers, Network } from 'lucide-react';
import type { ModelId } from './types';

export type Capability = 'reasoning' | 'code' | 'vision' | 'fast' | 'cost-efficient' | 'large-context' | 'complex-math' | 'efficiency' | 'agentic';

export interface ModelDef {
  id: ModelId;
  name: string;
  icon: LucideIcon;
  tier?: 'premium' | 'balanced' | 'fast';
  capabilities: Capability[];
  description?: string;
  /** Blended $/1M tokens for cost-awareness badges/tooltips. */
  costPer1MTokens?: number;
  /**
   * Whether this model accepts image input. `false` = proven text-only (block
   * attachments); `true`/`undefined` = allow. Distinct from the `'vision'`
   * capability tag above, which is incomplete/unreliable today (e.g. multimodal
   * models missing the tag) — only `supportsImages` gates the attach guard.
   * Set only for audited models (e.g. glm-5.3); full audit in PAN-1685.
   */
  supportsImages?: boolean;
  /** Said wherever the model is offered, when not every account can run it (PAN-8565). */
  accessNote?: string;
}

interface ProviderDef {
  name: string;
  models: ModelDef[];
}

/**
 * Models grouped by provider.
 *
 * TODO: Consolidate to a single source of truth by fetching from
 * /api/settings/available-models and deriving tier/capabilities from backend
 * skill scores. This local catalog currently powers conversation/provider model
 * selects after the legacy AgentCards UI removal.
 */
export const MODELS_BY_PROVIDER: Record<string, ProviderDef> = {
  meta: {
    name: 'Meta (Muse)',
    models: [
      { id: 'muse-wonder-1.0', name: 'Muse Wonder 1.0', icon: Sparkles, costPer1MTokens: 12, capabilities: ['code', 'reasoning', 'large-context'], description: 'Frontier model: $4.00 input / $0.20 cached input / $20.00 output per million tokens.' },
      { id: 'muse-spark-1.3', name: 'Muse Spark 1.3 Standard', icon: Sparkles, costPer1MTokens: 2.75, capabilities: ['code', 'reasoning', 'large-context'], description: 'Standard: $1.25 input / $0.15 cached input / $4.25 output per million tokens.' },
      { id: 'muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor (training data)', icon: Sparkles, costPer1MTokens: 0.15, capabilities: ['code', 'reasoning', 'large-context', 'cost-efficient'], description: 'Contributor: $0.10 input / $0.002 cached input / $0.20 output per million tokens. Prompts and replies may train Meta models.' },
      { id: 'muse-ember-1.0', name: 'Muse Ember 1.0', icon: Sparkles, costPer1MTokens: 0.3, capabilities: ['code', 'reasoning', 'large-context', 'cost-efficient'], description: 'Low-cost Standard model: $0.10 input / $0.004 cached input / $0.50 output per million tokens. Above 200K input tokens Meta bills $0.30 / $0.012 / $1.50.' },
      { id: 'muse-ember-1.1' as ModelId, name: 'Muse Ember 1.1 (1M context)', icon: Sparkles, tier: 'fast', costPer1MTokens: 0.21, capabilities: ['code', 'reasoning', 'large-context', 'cost-efficient'], supportsImages: true, description: 'Low-cost Standard model: $0.07 input / $0.002 cached input / $0.35 output per million tokens at every prompt length.' },
      { id: 'muse-wonder-full-1.0', name: 'Muse Wonder Full 1.0', icon: Sparkles, costPer1MTokens: 0, capabilities: ['code', 'reasoning', 'large-context'], description: 'Muse Code-only subscription model: no per-token price, billed through the Power ($50/mo) or Maximum ($200/mo) Muse Code plan. Not available via the Meta Model API.' },
    ],
  },
  anthropic: {
    name: 'Anthropic',
    models: [
      { id: 'claude-fable-5-2' as ModelId, name: 'Claude Fable 5.2 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 24, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Current Fable (November 2026): 1M context, 128K output, low to max effort; $8 in / $40 out; needs Claude Code 2.1.321+' },
      { id: 'claude-fable-5-1' as ModelId, name: 'Claude Fable 5.1 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 30, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Previous Fable: 1M context, $10 in / $50 out' },
      { id: 'claude-fable-5' as ModelId, name: 'Claude Fable 5 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 30, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Mythos-class flagship — long-horizon autonomous work, low→max effort. ~2× Opus pricing ($10 in / $50 out).' },
      { id: 'claude-opus-5-6' as ModelId, name: 'Claude Opus 5.6 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 12, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Current Opus (December 2026) — long-running agentic coding, 128K output, always-on thinking, low→max effort; $4 in / $20 out; needs Claude Code 2.1.354+' },
      { id: 'claude-opus-5-5' as ModelId, name: 'Claude Opus 5.5 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 12, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Previous Opus (September 2026) — long-running agentic coding, 128K output, always-on thinking, low→max effort' },
      { id: 'claude-opus-5' as ModelId, name: 'Claude Opus 5 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 15, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Previous Opus (July 2026) — near-Fable-5 capability at half the cost, 1M context, low→max effort' },
      { id: 'claude-opus-4-8' as ModelId, name: 'Claude Opus 4.8 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 15, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Previous flagship — xhigh/max effort, deepest reasoning' },
      { id: 'claude-opus-4-7' as ModelId, name: 'Claude Opus 4.7 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 15, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Previous flagship — xhigh/max effort, deepest reasoning' },
      { id: 'claude-opus-4-6' as ModelId, name: 'Claude Opus 4.6 (200K context)', icon: Gem, tier: 'premium', costPer1MTokens: 15, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Previous Opus, strong reasoning and planning' },
      { id: 'claude-sonnet-5-6' as ModelId, name: 'Claude Sonnet 5.6 (1M context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Current Sonnet (December 2026) — 1M context, 128K output, low→max effort; $2 in / $10 out; needs Claude Code 2.1.354+' },
      { id: 'claude-sonnet-5-5' as ModelId, name: 'Claude Sonnet 5.5 (1M context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Previous Sonnet (September 2026) — 1M context, 128K output, low→max effort; needs Claude Code 2.1.284+' },
      { id: 'claude-sonnet-5' as ModelId, name: 'Claude Sonnet 5 (1M context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Previous Sonnet — 1M context, standard pricing' },
      { id: 'claude-sonnet-4-6' as ModelId, name: 'Claude Sonnet 4.6 (200K context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 9, capabilities: ['reasoning', 'code', 'vision', 'agentic'], description: 'Previous Sonnet — fast, capable, great for implementation' },
      { id: 'claude-haiku-5-5' as ModelId, name: 'Claude Haiku 5.5 (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.3, capabilities: ['fast', 'cost-efficient', 'code', 'large-context'], description: 'Current Haiku (October 2026) — 1M context, 128K output, low→max effort; prompts over 100K tokens cost 5×; needs Claude Code 2.1.293+' },
      { id: 'claude-haiku-4-5' as ModelId, name: 'Claude Haiku 4.5 (200K context)', icon: Zap, tier: 'fast', costPer1MTokens: 3, capabilities: ['fast', 'cost-efficient', 'code'], description: 'Fastest, ideal for simple tasks' },
    ],
  },
  openai: {
    name: 'OpenAI',
    // September 2026 catalog: GPT 5.2–5.5 selections migrate through MODEL_DEPRECATIONS.
    models: [
      // PAN-3388: bare gpt-5.6 ids pin the session window to the 272K billing
      // tier (>272K input bills 2x in / 1.5x out for the full request); the
      // [372k] variants opt into the long window at that surcharge.
      { id: 'gpt-6.3-astra' as ModelId, name: 'GPT-6.3 Astra (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 24, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6.3 flagship (December 11, 2026), successor to GPT-6.2 Astra. 272K session window (billing-tier safe), $8 in / $0.40 cached / $40 out per 1M. Codex under ChatGPT sign-in needs CLI 0.177.1+.' },
      { id: 'gpt-6.2-astra' as ModelId, name: 'GPT-6.2 Astra (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 24, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6.2 flagship (November 2026), successor to GPT-6 Astra. 272K session window (billing-tier safe), $8 in / $0.40 cached / $40 out per 1M. Codex under ChatGPT sign-in needs CLI 0.170.0+.' },
      { id: 'gpt-6.2-sol' as ModelId, name: 'GPT-6.2 Sol (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6.2 mid tier (November 2026), successor to GPT-6.1 Sol. 272K session window (billing-tier safe), $2 in / $0.10 cached / $10 out per 1M. Codex under ChatGPT sign-in needs CLI 0.170.0+.' },
      { id: 'gpt-6-astra' as ModelId, name: 'GPT-6 Astra (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 30, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI flagship (September 2026), first GPT-6 generation. 272K session window (billing-tier safe), $10 in / $50 out per 1M.' },
      { id: 'gpt-6.1-sol' as ModelId, name: 'GPT-6.1 Sol (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6.1 mid tier (September 29, 2026), successor to GPT-6 Sol. 272K session window (billing-tier safe, same cap Overdeck applies to GPT-6 Sol), $2 in / $0.10 cached / $10 out per 1M. Codex under ChatGPT sign-in needs CLI 0.159.0+.' },
      { id: 'gpt-6.1-terra' as ModelId, name: 'GPT-6.1 Terra (272K context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 3, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6.1 workhorse tier (October 26, 2026), below GPT-6.1 Sol. 272K session window (billing-tier safe), $1 in / $0.05 cached / $5 out per 1M. Codex under ChatGPT sign-in needs CLI 0.159.0+.' },
      { id: 'gpt-6-sol' as ModelId, name: 'GPT-6 Sol (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI GPT-6 mid tier (September 2026), successor to GPT-5.6 Sol. 272K session window (billing-tier safe), $2 in / $10 out per 1M.' },
      { id: 'gpt-6-luna' as ModelId, name: 'GPT-6 Luna (272K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.3, capabilities: ['fast', 'cost-efficient', 'code'], description: 'OpenAI GPT-6 fast/cheap tier (September 2026), successor to GPT-5.6 Luna. 272K session window (billing-tier safe), $0.10 in / $0.50 out per 1M.' },
      { id: 'gpt-6-astra-law' as ModelId, name: 'GPT-6 Astra for Law (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 30, capabilities: ['reasoning', 'large-context'], description: 'OpenAI GPT-6 Astra legal configuration. 272K session window, $10 in / $1 cached / $50 out per 1M (promotional through at least December 31, 2026). Codex harness only.' },
      { id: 'gpt-6-rosalind' as ModelId, name: 'GPT-6 Rosalind (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 45, capabilities: ['reasoning', 'large-context'], description: 'OpenAI life-sciences model (October 30, 2026). API access requires OpenAI\'s trusted-access program. 272K session window, $15 in / $1.50 cached / $75 out per 1M. Codex harness only.' },
      { id: 'gpt-5.6-sol' as ModelId, name: 'GPT-5.6 Sol, API key, billed by use (272K context)', icon: Gem, tier: 'premium', costPer1MTokens: 17.5, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI flagship (July 2026). Not served with a ChatGPT sign-in since 2026-12-02. 272K session window (billing-tier safe), $5 in / $30 out per 1M.' },
      { id: 'gpt-5.6-sol[372k]' as ModelId, name: 'GPT-5.6 Sol, API key, billed by use (372K context)', icon: Gem, tier: 'premium', costPer1MTokens: 17.5, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Sol with the 372K long-context window. API input past 272K bills at 2x in / 1.5x out for the whole request — for long-research sessions that accept the surcharge.' },
      { id: 'gpt-5.6-terra' as ModelId, name: 'GPT-5.6 Terra, API key, billed by use (272K context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 7, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'OpenAI balanced tier (July 2026). GPT-5.5-competitive at lower cost. Not served with a ChatGPT sign-in since 2026-12-02. 272K session window (billing-tier safe), $2 in / $12 out per 1M.' },
      { id: 'gpt-5.6-terra[372k]' as ModelId, name: 'GPT-5.6 Terra, API key, billed by use (372K context)', icon: Sparkles, tier: 'balanced', costPer1MTokens: 7, capabilities: ['reasoning', 'code', 'vision', 'agentic', 'large-context'], description: 'Terra with the 372K long-context window. API input past 272K bills at 2x in / 1.5x out for the whole request.' },
      { id: 'gpt-5.6-luna' as ModelId, name: 'GPT-5.6 Luna (272K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.7, capabilities: ['fast', 'cost-efficient', 'code'], description: 'OpenAI fastest/cheapest tier (July 2026). 272K session window (billing-tier safe), $0.20 in / $1.20 out per 1M.' },
      { id: 'gpt-5.6-luna[372k]' as ModelId, name: 'GPT-5.6 Luna (372K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.7, capabilities: ['fast', 'cost-efficient', 'code'], description: 'Luna with the 372K long-context window. API input past 272K bills at 2x in / 1.5x out for the whole request.' },
    ],
  },
  google: {
    name: 'Google',
    models: [
      { id: 'gemini-4-neon' as ModelId, name: 'Gemini 4 Neon (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 9, capabilities: ['reasoning', 'large-context', 'code'], description: 'Gemini 4 frontier model with fast end-to-end task completion; thinks up to xhigh. $3/$15 per MTok.' },
      { id: 'gemini-4-carbon' as ModelId, name: 'Gemini 4 Carbon (1M context)', icon: Layers, tier: 'balanced', costPer1MTokens: 12, capabilities: ['reasoning', 'large-context', 'code'], description: 'Google\'s strongest Gemini 4 reasoning model. $4/$20 per MTok.' },
      { id: 'gemini-4-hydrogen' as ModelId, name: 'Gemini 4 Hydrogen (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 4.5, capabilities: ['fast', 'cost-efficient', 'large-context'], description: 'Fast, efficient Gemini 4 for everyday coding and agentic work; thinks up to xhigh. $1.50/$7.50 per MTok; free tier available.' },
      { id: 'gemini-helium' as ModelId, name: 'Gemini Helium (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 4.5, capabilities: ['fast', 'cost-efficient', 'code', 'large-context'], supportsImages: true, description: 'Fast Gemini for everyday coding; thinks up to xhigh. $1.50/$7.50 per MTok.' },
      { id: 'gemini-3.8-flash' as ModelId, name: 'Gemini 3.8 Flash (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 2.25, capabilities: ['reasoning', 'large-context', 'code'], description: 'Stable Gemini Flash. $0.75/$3.75 per MTok through 2026-12-31, then $1.50/$7.50.' },
      { id: 'gemini-3.6-flash' as ModelId, name: 'Gemini 3.6 Flash (1M context)', icon: Layers, tier: 'balanced', costPer1MTokens: 2.25, capabilities: ['reasoning', 'large-context', 'code'], description: 'Stable Gemini Flash (July 2026). $0.75/$3.75 per MTok through 2026-12-31, then $1.50/$7.50.' },
      { id: 'gemini-3.1-pro-preview' as ModelId, name: 'Gemini 3.1 Pro (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 7, capabilities: ['reasoning', 'large-context', 'code'], description: 'Google flagship, 1M context, strong agentic coding' },
      { id: 'gemini-3.5-flash-lite' as ModelId, name: 'Gemini 3.5 Flash Lite (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 1.4, capabilities: ['fast', 'cost-efficient', 'large-context'], description: 'Current model; see provider documentation for availability and pricing.' },
      { id: 'gemini-3.1-flash-lite' as ModelId, name: 'Gemini 3.1 Flash Lite, ends 2027-05-07 (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.875, capabilities: ['fast', 'cost-efficient', 'large-context'], description: 'GA successor of the 3.1 Flash Lite preview. $0.25/$1.50 per MTok. Google shuts it down 2027-05-07 (replacement: 3.5 Flash Lite).' },
    ],
  },
  kimi: {
    name: 'Kimi (Moonshot)',
    models: [
      { id: 'k3.1-pro' as ModelId, name: 'Kimi K3.1 Pro (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 6, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Kimi flagship coding model (Oct 2026). Post-trained K3, always-thinking, 1,048,576-token context.' },
      { id: 'k3.1-pro-highspeed' as ModelId, name: 'Kimi K3.1 Pro Highspeed (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 12, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'K3.1 Pro at 2-3x inference speed and 2x price. Needs a Kimi Code Allegretto (Pro) plan or higher.' },
      { id: 'k3.2-flash' as ModelId, name: 'Kimi K3.2 Flash (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.75, capabilities: ['fast', 'cost-efficient', 'code', 'large-context'], supportsImages: true, description: 'Kimi fast tier on the Claude Code harness. $0.30/$1.20 per MTok, 1,048,576-token context.' },
      { id: 'k3' as ModelId, name: 'Kimi K3, retiring soon (256K context)', icon: Gem, tier: 'premium', costPer1MTokens: 9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Kimi flagship coding model (July 2026). Always-thinking 2.8T MoE, 256K context.' },
      { id: 'k3[1m]' as ModelId, name: 'Kimi K3, retiring soon (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Kimi K3 coding endpoint with the full 1,048,576-token context window.' },
    ],
  },
  zai: {
    name: 'Zhipu (GLM)',
    models: [
      { id: 'glm-5.4' as ModelId, name: 'GLM-5.4 (1M context)', icon: Network, tier: 'premium', costPer1MTokens: 2.9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], supportsImages: true, description: 'Z.AI flagship. $1.40/$4.40 per MTok, 1M context, 128K output, image input.' },
      { id: 'glm-5.3' as ModelId, name: 'GLM-5.3 (1M context)', icon: Network, tier: 'premium', costPer1MTokens: 2.9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Current model; see provider documentation for availability and pricing.' },
      { id: 'glm-5.3-flash' as ModelId, name: 'GLM-5.3 Flash (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.325, capabilities: ['fast', 'cost-efficient', 'code', 'vision', 'large-context'], description: 'Z.AI fast tier. $0.15/$0.50 per MTok, 1M context, image and video input.' },
      { id: 'glm-5.3-flashx' as ModelId, name: 'GLM-5.3 FlashX (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.81, capabilities: ['fast', 'cost-efficient', 'code', 'vision', 'large-context'], description: 'Z.AI faster paid Flash tier. $0.37/$1.25 per MTok, 1M context, image and video input.' },
      { id: 'glm-5.2' as ModelId, name: 'GLM-5.2 (1M context)', icon: Network, tier: 'premium', costPer1MTokens: 2.9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Z.AI flagship, 1M context, high/max effort, strong agentic coding. Text-only (vision is a separate model line).' },
      { id: 'glm-5.1' as ModelId, name: 'GLM-5.1 (200K context)', icon: Network, tier: 'premium', costPer1MTokens: 2.9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Previous Z.AI flagship, 200K context, strong agentic coding. Text-only (vision is a separate model line).' },
    ],
  },
  minimax: {
    name: 'MiniMax',
    models: [
      { id: 'MiniMax-M4' as ModelId, name: 'M4 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 1.95, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], supportsImages: true, description: 'MiniMax flagship. $0.80/$3.10 per MTok, 1M context, 256K output, image input.' },
      { id: 'MiniMax-M4-Highspeed' as ModelId, name: 'M4 Highspeed (1M context)', icon: Zap, tier: 'premium', costPer1MTokens: 3.9, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], supportsImages: true, description: 'M4 at a higher speed and 2x the price. $1.60/$6.20 per MTok.' },
      { id: 'MiniMax-M3' as ModelId, name: 'M3 (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 1.5, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'MSA architecture, 1M context, top-tier coding, native multimodal' },
      { id: 'MiniMax-M3.1-Flash' as ModelId, name: 'M3.1 Flash (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.375, capabilities: ['code', 'agentic', 'fast', 'large-context'], description: 'Multimodal coding model with tunable thinking depth. 1M context, $0.15/M in, $0.60/M out.' },
      { id: 'minimax-m2.7-highspeed' as ModelId, name: 'M2.7 Highspeed (204.8K context)', icon: Zap, tier: 'premium', costPer1MTokens: 1.5, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: '56.22% SWE-Pro, 100 tps, 204K context, $0.06/M blended' },
      { id: 'minimax-m2.7' as ModelId, name: 'M2.7 (204.8K context)', icon: Layers, tier: 'balanced', costPer1MTokens: 1.5, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: '56.22% SWE-Pro, 10B active params, 204K context' },
    ],
  },
  mimo: {
    name: 'Xiaomi MiMo',
    models: [
      { id: 'mimo-v2.6-pro' as ModelId, name: 'MiMo V2.6 Pro (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 0.6525, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'Flagship reasoning model, 1M context, 128K output. $0.435/M in, $0.87/M out.' },
      { id: 'mimo-v2.6-flash' as ModelId, name: 'MiMo V2.6 Flash (1M context)', icon: Zap, tier: 'balanced', costPer1MTokens: 0.21, capabilities: ['code', 'agentic', 'fast', 'large-context'], description: 'Fast multimodal model, 1M context, 128K output. $0.14/M in, $0.28/M out.' },
      { id: 'mimo-v2.6-pro-ultraspeed' as ModelId, name: 'MiMo V2.6 Pro UltraSpeed (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 6.525, capabilities: ['reasoning', 'code', 'agentic', 'fast', 'large-context'], description: 'High-speed V2.6 Pro serving, 1M context. $4.35/M in, $8.70/M out.' },
    ],
  },
  nous: {
    name: 'Nous Portal',
    models: [
      { id: 'qwen/qwen3.6-plus' as ModelId, name: 'Qwen 3.6 Plus (1M context)', icon: Network, tier: 'premium', costPer1MTokens: 0, capabilities: ['reasoning', 'code', 'agentic', 'large-context', 'cost-efficient'], description: 'Qwen 3.6 Plus via Nous Portal, currently free with 1M context.' },
    ],
  },
  dashscope: {
    name: 'Alibaba DashScope',
    models: [
      { id: 'qwen4-max' as ModelId, name: 'Qwen4 Max (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 3, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], supportsImages: true, description: 'DashScope flagship. $1.50/$4.50 per MTok, 1,000,000-token context, image input.' },
      { id: 'qwen3.7-max' as ModelId, name: 'Qwen3.7 Max (256K context)', icon: Gem, tier: 'premium', costPer1MTokens: 5, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'DashScope Qwen3.7 Max. $2.50/$7.50 per MTok.' },
      { id: 'qwen3.7-plus' as ModelId, name: 'Qwen3.7 Plus (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 1, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'DashScope balanced tier. $0.40/$1.60 per MTok up to 256K input (limited-time discount).' },
      { id: 'qwen3.8-flash' as ModelId, name: 'Qwen3.8 Flash (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 0.31, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'DashScope fast tier. $0.15/$0.47 per MTok, 1M context.' },
      { id: 'qwen3.8-max' as ModelId, name: 'Qwen3.8 Max (1M context)', icon: Gem, tier: 'premium', costPer1MTokens: 4, capabilities: ['reasoning', 'code', 'agentic', 'large-context'], description: 'DashScope Qwen3.8 Max. $2/$6 per MTok, 1,000,000-token context.' },
    ],
  },
  xai: {
    name: 'xAI (Grok)',
    models: [
      { id: 'grok-5-beta' as ModelId, name: 'Grok 5 (beta)', icon: Layers, tier: 'premium', costPer1MTokens: 2, capabilities: ['reasoning', 'code', 'large-context'], supportsImages: true, accessNote: 'Needs beta access from xAI', description: 'Needs beta access from xAI. 576K context, $1/M in, $3/M out during the beta; a prompt of 256K+ tokens bills the whole request at double.' },
      { id: 'grok-4.7' as ModelId, name: 'Grok 4.7 (500K context)', icon: Layers, tier: 'premium', costPer1MTokens: 4, capabilities: ['reasoning', 'code', 'large-context'], description: 'xAI flagship. 500K context, $2/M in, $6/M out; a prompt of 200K+ tokens bills the whole request at double.' },
      { id: 'grok-4.6' as ModelId, name: 'Grok 4.6 (500K context)', icon: Layers, tier: 'premium', costPer1MTokens: 4, capabilities: ['reasoning', 'code', 'large-context'], supportsImages: true, description: '500K context, $2/M in, $6/M out; a prompt of 200K+ tokens bills the whole request at double.' },
      { id: 'grok-4.5' as ModelId, name: 'Grok 4.5 (500K context)', icon: Layers, tier: 'premium', costPer1MTokens: 4, capabilities: ['reasoning', 'code', 'large-context'], supportsImages: true, description: '500K context, $2/M in, $6/M out; a prompt of 200K+ tokens bills the whole request at double.' },
      { id: 'grok-4.3' as ModelId, name: 'Grok 4.3 (1M context)', icon: Zap, tier: 'balanced', costPer1MTokens: 1.875, capabilities: ['reasoning', 'code', 'large-context'], description: '1M context, $1.25/M in, $2.50/M out; a prompt of 200K+ tokens bills the whole request at double.' },
    ],
  },
  groq: {
    name: 'Groq',
    models: [
      { id: 'openai/gpt-oss-120b' as ModelId, name: 'GPT OSS 120B (131K context)', icon: Zap, tier: 'balanced', costPer1MTokens: 0.52, capabilities: ['reasoning', 'code', 'fast'], description: 'OpenAI open-weight model on Groq. 131K context, $0.33/M in, $0.71/M out.' },
      { id: 'openai/gpt-oss-20b' as ModelId, name: 'GPT OSS 20B (131K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.265, capabilities: ['code', 'fast', 'cost-efficient'], description: 'Small OpenAI open-weight model on Groq. 131K context, $0.17/M in, $0.36/M out.' },
      { id: 'qwen/qwen3.8-27b' as ModelId, name: 'Qwen3.8 27B (131K context)', icon: Zap, tier: 'fast', costPer1MTokens: 2.4, capabilities: ['reasoning', 'code', 'fast'], supportsImages: true, description: 'Qwen open-weight model on Groq. 131K context, $0.80/M in, $4.00/M out, image input.' },
    ],
  },
  cerebras: {
    name: 'Cerebras',
    models: [
      { id: 'gpt-oss-120b' as ModelId, name: 'GPT OSS 120B (131K context)', icon: Zap, tier: 'balanced', costPer1MTokens: 0.55, capabilities: ['reasoning', 'code', 'fast'], description: 'OpenAI open-weight model on Cerebras. 131K context and 40K output on the paid tier, $0.35/M in, $0.75/M out.' },
      { id: 'qwen-3.8-27b' as ModelId, name: 'Qwen 3.8 27B (131K context)', icon: Zap, tier: 'fast', costPer1MTokens: 1.24, capabilities: ['reasoning', 'code', 'fast'], supportsImages: true, description: 'Qwen open-weight model on Cerebras. 131K context, $0.99/M in, $1.49/M out, image input.' },
      { id: 'inkling-2-small' as ModelId, name: 'Inkling 2 Small (262K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.845, capabilities: ['reasoning', 'code', 'fast'], supportsImages: true, description: 'Limited preview on Cerebras, evaluation until 2027-01-13. $0.19/M in, $1.50/M out, image input.' },
    ],
  },
  mistral: {
    name: 'Mistral AI',
    models: [
      { id: 'mistral-large-latest' as ModelId, name: 'Mistral Large (latest, 1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 1.4, capabilities: ['reasoning', 'code', 'large-context'], description: 'Alias of the current Mistral Large. 1M context, $0.70/M in, $0.07/M cached, $2.10/M out.' },
      { id: 'mistral-small-latest' as ModelId, name: 'Mistral Small (latest, 256K context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.375, capabilities: ['code', 'fast', 'cost-efficient'], description: 'Alias of the current Mistral Small. 256K context, $0.15/M in, $0.60/M out.' },
      { id: 'mistral-large-4-0' as ModelId, name: 'Mistral Large 4 (1M context)', icon: Layers, tier: 'premium', costPer1MTokens: 1.4, capabilities: ['reasoning', 'code', 'large-context'], description: '1M context, $0.70/M in, $0.07/M cached, $2.10/M out.' },
      { id: 'mistral-5-flash' as ModelId, name: 'Mistral 5 Flash, preview (1M context)', icon: Zap, tier: 'balanced', costPer1MTokens: 0.405, capabilities: ['fast', 'cost-efficient', 'code', 'large-context'], supportsImages: true, description: 'Public Preview. 1M context, $0.21/M in, $0.025/M cached, $0.60/M out, image input.' },
      { id: 'mistral-5-nano' as ModelId, name: 'Mistral 5 Nano, preview (1M context)', icon: Zap, tier: 'fast', costPer1MTokens: 0.2025, capabilities: ['fast', 'cost-efficient', 'code', 'large-context'], supportsImages: true, description: 'Public Preview. 1M context, $0.105/M in, $0.0125/M cached, $0.30/M out, image input.' },
    ],
  },
  quantumllama: {
    name: 'QuantumLlama',
    models: [
      { id: 'ql-reason-70b' as ModelId, name: 'QL Reason 70B (200K context)', icon: FlaskConical, tier: 'premium', costPer1MTokens: 16, capabilities: ['reasoning', 'code', 'large-context'], description: 'Fictional benchmark provider (PAN-3252) — no live endpoint. 200K context, $8 in / $24 out per 1M.' },
      { id: 'ql-swift-8b' as ModelId, name: 'QL Swift 8B (128K context)', icon: FlaskConical, tier: 'balanced', costPer1MTokens: 4, capabilities: ['code', 'fast'], description: 'Fictional benchmark provider (PAN-3252) — no live endpoint. 128K context, $2 in / $6 out per 1M.' },
      { id: 'ql-nano-1b' as ModelId, name: 'QL Nano 1B (32K context)', icon: FlaskConical, tier: 'fast', costPer1MTokens: 0.8, capabilities: ['fast', 'cost-efficient'], description: 'Fictional benchmark provider (PAN-3252) — no live endpoint. 32K context, $0.40 in / $1.20 out per 1M.' },
    ],
  },
};

/** PAN-7431: providers whose models the Claude Code harness never runs; the one-shot model selects hide them. */
export const CLAUDE_CODE_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['google']);

/** Look up a model definition by id across all providers. */
export function findModelDef(modelId: string): ModelDef | undefined {
  for (const provider of Object.values(MODELS_BY_PROVIDER)) {
    const def = provider.models.find((m) => m.id === modelId);
    if (def) return def;
  }
  return undefined;
}

/**
 * Whether image attachments may be sent to a model. Permissive: returns `false`
 * ONLY for models flagged `supportsImages: false` (proven text-only, e.g.
 * glm-5.3); every other model — including unflagged ones — is allowed, so
 * the provider stays the final authority. Mirrors `modelSupportsImages` in
 * src/lib/model-capabilities.ts. PAN-1685.
 */
export function modelSupportsImages(modelId: string): boolean {
  return findModelDef(modelId)?.supportsImages !== false;
}

export type OpenRouterFavoriteModel = {
  id: string;
  name: string;
  promptCostPer1M: number | null;
  completionCostPer1M: number | null;
  contextLength: number | null;
  supportsThinking: boolean;
  category: string;
};
