/**
 * Cost Tracking System
 *
 * Track AI usage costs per feature, issue, and project.
 * Supports multiple AI providers with configurable pricing.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { formatDisplayCost } from './currency/display.js';
import { COSTS_DIR } from './paths.js';

// ============== Types ==============

export type AIProvider = 'anthropic' | 'openai' | 'google' | 'custom';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheTTL?: '5m' | '1h';  // Cache write TTL (default: '5m')
  /** The part of `cacheWriteTokens` written for 1 hour; when set it wins over `cacheTTL` (PAN-7459). */
  cacheWrite1hTokens?: number;
}

export interface CostEntry {
  id: string;
  timestamp: string;
  provider: AIProvider;
  model: string;
  issueId?: string;
  featureId?: string;
  agentId?: string;
  operation: string;
  usage: TokenUsage;
  cost: number;
  currency: string;
  metadata?: Record<string, any>;
}

export interface CostSummary {
  totalCost: number;
  currency: string;
  period: {
    start: string;
    end: string;
  };
  byProvider: Record<AIProvider, number>;
  byModel: Record<string, number>;
  byIssue: Record<string, number>;
  byFeature: Record<string, number>;
  entryCount: number;
  totalTokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface CostBudget {
  id: string;
  name: string;
  type: 'issue' | 'feature' | 'project' | 'daily' | 'monthly';
  limit: number;
  currency: string;
  spent: number;
  alertThreshold: number; // e.g., 0.8 = alert at 80%
  enabled: boolean;
}

export interface ModelPricing {
  provider: AIProvider;
  model: string;
  inputPer1k: number;
  outputPer1k: number;
  cacheReadPer1k?: number;
  cacheWrite5mPer1k?: number;  // 5-minute TTL (default)
  cacheWrite1hPer1k?: number;  // 1-hour TTL
  currency: string;
}

// ============== Pricing Data ==============

export const DEFAULT_PRICING: ModelPricing[] = [
  // Meta published Muse rates, per 1K tokens (Spark 2026-09-08, Ember 2026-11-10).
  { provider: 'custom', model: 'muse-wonder-1.0', inputPer1k: 0.004, outputPer1k: 0.02, cacheReadPer1k: 0.0002, currency: 'USD' },
  { provider: 'custom', model: 'muse-spark-1.3', inputPer1k: 0.00125, outputPer1k: 0.00425, cacheReadPer1k: 0.00015, currency: 'USD' },
  { provider: 'custom', model: 'muse-spark-1.3-contributor', inputPer1k: 0.0001, outputPer1k: 0.0002, cacheReadPer1k: 0.000002, currency: 'USD' },
  { provider: 'custom', model: 'muse-ember-1.0', inputPer1k: 0.0001, outputPer1k: 0.0005, cacheReadPer1k: 0.000004, currency: 'USD' },
  // Ember 1.1 has no long-context rate (Meta pricing page, 2026-12-29).
  { provider: 'custom', model: 'muse-ember-1.1', inputPer1k: 0.00007, outputPer1k: 0.00035, cacheReadPer1k: 0.000002, currency: 'USD' },
  // TypeSafe Jev (PAN-4369): $0.042/Mtok input, output free. The exact -free row is required:
  // getPricing() falls back to a prefix match, which would otherwise price jev-1.13-free as paid.
  { provider: 'custom', model: 'jev-1.13', inputPer1k: 0.000042, outputPer1k: 0, currency: 'USD' },
  { provider: 'custom', model: 'jev-1.13-free', inputPer1k: 0, outputPer1k: 0, currency: 'USD' },
  // Anthropic - Fable 5.2 (2026-11-09): $8/M input, $40/M output, $0.20/M cache
  // read (0.025x input, as on Fable 5.1), $10/M 5m and $16/M 1h cache write.
  { provider: 'anthropic', model: 'claude-fable-5-2', inputPer1k: 0.008, outputPer1k: 0.040, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.010, cacheWrite1hPer1k: 0.016, currency: 'USD' },
  // Anthropic - Fable 5 (Mythos-class flagship): $10/M input, $50/M output. Cache
  // rates mirror Anthropic's standard ratios (read 0.1×, write-5m 1.25×, write-1h 2× of input).
  { provider: 'anthropic', model: 'claude-fable-5-1', inputPer1k: 0.010, outputPer1k: 0.050, cacheReadPer1k: 0.00025, cacheWrite5mPer1k: 0.0125, cacheWrite1hPer1k: 0.020, currency: 'USD' },
  { provider: 'anthropic', model: 'claude-fable-5', inputPer1k: 0.010, outputPer1k: 0.050, cacheReadPer1k: 0.001, cacheWrite5mPer1k: 0.0125, cacheWrite1hPer1k: 0.020, currency: 'USD' },
  // Anthropic - Opus 5.6 (December 2026): same rates as Opus 5.5 — $4/M input, $20/M output,
  // $0.20/M cache read, $5/M 5m and $8/M 1h cache write.
  { provider: 'anthropic', model: 'claude-opus-5-6', inputPer1k: 0.004, outputPer1k: 0.020, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.005, cacheWrite1hPer1k: 0.008, currency: 'USD' },
  // Anthropic - Opus 5.5 (September 2026): $4/M input, $20/M output; cache
  // reads use the model-specific 0.05x rate, while writes remain 1.25x/2x input.
  { provider: 'anthropic', model: 'claude-opus-5-5', inputPer1k: 0.004, outputPer1k: 0.020, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.005, cacheWrite1hPer1k: 0.008, currency: 'USD' },
  // Anthropic - Opus 5 (July 2026): $5/M input, $25/M output — same rates as Opus 4.8,
  // half of Fable 5. Standard cache ratios (read 0.1×, write-5m 1.25×, write-1h 2× of input).
  { provider: 'anthropic', model: 'claude-opus-5', inputPer1k: 0.005, outputPer1k: 0.025, cacheReadPer1k: 0.0005, cacheWrite5mPer1k: 0.00625, cacheWrite1hPer1k: 0.01, currency: 'USD' },
  // Anthropic - 4.8 series (same pricing tier as 4.7/4.6 — verify at launch)
  { provider: 'anthropic', model: 'claude-opus-4-8', inputPer1k: 0.005, outputPer1k: 0.025, cacheReadPer1k: 0.0005, cacheWrite5mPer1k: 0.00625, cacheWrite1hPer1k: 0.01, currency: 'USD' },
  // Anthropic - 4.7 series
  { provider: 'anthropic', model: 'claude-opus-4-7', inputPer1k: 0.005, outputPer1k: 0.025, cacheReadPer1k: 0.0005, cacheWrite5mPer1k: 0.00625, cacheWrite1hPer1k: 0.01, currency: 'USD' },
  // Anthropic - Sonnet 5.6 (December 2026): same rates as Sonnet 5.5 — $2/M input, $10/M output,
  // $0.10/M cache read, $2.50/M 5m and $4/M 1h cache write.
  { provider: 'anthropic', model: 'claude-sonnet-5-6', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0001, cacheWrite5mPer1k: 0.0025, cacheWrite1hPer1k: 0.004, currency: 'USD' },
  // Anthropic - Sonnet 5.5 (2026-09-28): same rates as Sonnet 5, except cache
  // reads, which Anthropic cut from $0.20/M to $0.10/M on 2026-10-07.
  { provider: 'anthropic', model: 'claude-sonnet-5-5', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0001, cacheWrite5mPer1k: 0.0025, cacheWrite1hPer1k: 0.004, currency: 'USD' },
  // Anthropic retained Sonnet 5 launch pricing as standard; the planned September increase was cancelled.
  { provider: 'anthropic', model: 'claude-sonnet-5', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.0025, cacheWrite1hPer1k: 0.004, currency: 'USD' },
  // Anthropic - 4.6 series (API IDs use dashes: claude-opus-4-6, claude-sonnet-4-6, claude-haiku-4-5)
  { provider: 'anthropic', model: 'claude-opus-4-6', inputPer1k: 0.005, outputPer1k: 0.025, cacheReadPer1k: 0.0005, cacheWrite5mPer1k: 0.00625, cacheWrite1hPer1k: 0.01, currency: 'USD' },
  { provider: 'anthropic', model: 'claude-sonnet-4-6', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.0003, cacheWrite5mPer1k: 0.00375, cacheWrite1hPer1k: 0.006, currency: 'USD' },
  // Anthropic - Haiku 5.5 (2026-10-07): rates for prompts up to 100K tokens. Prompts
  // over 100K tokens cost exactly 5x on every component; calculateCost applies it.
  { provider: 'anthropic', model: 'claude-haiku-5-5', inputPer1k: 0.0001, outputPer1k: 0.0005, cacheReadPer1k: 0.00001, cacheWrite5mPer1k: 0.000125, cacheWrite1hPer1k: 0.0002, currency: 'USD' },
  { provider: 'anthropic', model: 'claude-haiku-4-5', inputPer1k: 0.001, outputPer1k: 0.005, cacheReadPer1k: 0.0001, cacheWrite5mPer1k: 0.00125, cacheWrite1hPer1k: 0.002, currency: 'USD' },
  // Anthropic - 4.x series
  { provider: 'anthropic', model: 'claude-opus-4-1', inputPer1k: 0.015, outputPer1k: 0.075, cacheReadPer1k: 0.0015, cacheWrite5mPer1k: 0.01875, cacheWrite1hPer1k: 0.03, currency: 'USD' },
  { provider: 'anthropic', model: 'claude-opus-4', inputPer1k: 0.015, outputPer1k: 0.075, cacheReadPer1k: 0.0015, cacheWrite5mPer1k: 0.01875, cacheWrite1hPer1k: 0.03, currency: 'USD' },
  { provider: 'anthropic', model: 'claude-sonnet-4', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.0003, cacheWrite5mPer1k: 0.00375, cacheWrite1hPer1k: 0.006, currency: 'USD' },
  // Anthropic - Legacy
  { provider: 'anthropic', model: 'claude-haiku-3', inputPer1k: 0.00025, outputPer1k: 0.00125, cacheReadPer1k: 0.00003, cacheWrite5mPer1k: 0.0003, cacheWrite1hPer1k: 0.0005, currency: 'USD' },
  // OpenAI — prices per developers.openai.com/api/docs/pricing (May 2026);
  // gpt-6-astra per developers.openai.com/api/docs/models/gpt-6-astra (Sept 2026)
  { provider: 'openai', model: 'gpt-6-astra', inputPer1k: 0.010, outputPer1k: 0.050, cacheReadPer1k: 0.001, currency: 'USD' },
  // gpt-6.3-astra (released 2026-12-11): same price as gpt-6.2-astra per OpenAI launch coverage and the
  // ChatGPT Enterprise rate card (checked 2026-12-11). Its >272K tier is not modeled, same as the GPT-6 rows.
  { provider: 'openai', model: 'gpt-6.3-astra', inputPer1k: 0.008, outputPer1k: 0.040, cacheReadPer1k: 0.0004, currency: 'USD' },
  // gpt-6.2-astra / gpt-6.2-sol per developers.openai.com/api/docs/pricing (checked 2026-11-18).
  // Their >272K tier (astra $16/$0.80/$60, sol $4/$0.20/$15) is not modeled, same as the GPT-5.6/6 rows.
  { provider: 'openai', model: 'gpt-6.2-astra', inputPer1k: 0.008, outputPer1k: 0.040, cacheReadPer1k: 0.0004, currency: 'USD' },
  { provider: 'openai', model: 'gpt-6.2-sol', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0001, currency: 'USD' },
  // gpt-6.1-sol per developers.openai.com/api/docs/models/gpt-6.1-sol (2026-09-29)
  { provider: 'openai', model: 'gpt-6.1-sol', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0001, currency: 'USD' },
  // gpt-6.1-terra per developers.openai.com/api/docs/models/gpt-6.1-terra (2026-10-26)
  { provider: 'openai', model: 'gpt-6.1-terra', inputPer1k: 0.001, outputPer1k: 0.005, cacheReadPer1k: 0.00005, currency: 'USD' },
  // gpt-6-rosalind / gpt-6-astra-law per developers.openai.com/api/docs/pricing (checked 2026-11-02).
  // Rosalind's >272K tier ($30/$3/$112.50) is not modeled, same as the GPT-5.6/6 rows. Astra for Law is promotional through at least 2026-12-31.
  { provider: 'openai', model: 'gpt-6-rosalind', inputPer1k: 0.015, outputPer1k: 0.075, cacheReadPer1k: 0.0015, currency: 'USD' },
  { provider: 'openai', model: 'gpt-6-astra-law', inputPer1k: 0.010, outputPer1k: 0.050, cacheReadPer1k: 0.001, currency: 'USD' },
  // gpt-6-sol / gpt-6-luna per developers.openai.com/api/docs/models/gpt-6-sol and /gpt-6-luna (2026-09-22)
  { provider: 'openai', model: 'gpt-6-sol', inputPer1k: 0.002, outputPer1k: 0.010, cacheReadPer1k: 0.0002, currency: 'USD' },
  { provider: 'openai', model: 'gpt-6-luna', inputPer1k: 0.0001, outputPer1k: 0.0005, cacheReadPer1k: 0.00001, currency: 'USD' },
  // gpt-5.6-sol/terra/luna per developers.openai.com/api/docs/pricing (Sol and Terra checked
  // 2026-12-29: Sol's promotional $4/$20 has ended).
  { provider: 'openai', model: 'gpt-5.6-sol', inputPer1k: 0.005, outputPer1k: 0.030, cacheReadPer1k: 0.0005, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.6-terra', inputPer1k: 0.002, outputPer1k: 0.012, cacheReadPer1k: 0.0002, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.6-luna', inputPer1k: 0.0002, outputPer1k: 0.0012, cacheReadPer1k: 0.00002, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.5', inputPer1k: 0.005, outputPer1k: 0.030, cacheReadPer1k: 0.0005, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.5-pro', inputPer1k: 0.030, outputPer1k: 0.180, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.4', inputPer1k: 0.0025, outputPer1k: 0.015, cacheReadPer1k: 0.00025, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.4-mini', inputPer1k: 0.00075, outputPer1k: 0.0045, cacheReadPer1k: 0.000075, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.4-pro', inputPer1k: 0.030, outputPer1k: 0.180, currency: 'USD' },
  { provider: 'openai', model: 'gpt-4.1-nano', inputPer1k: 0.0001, outputPer1k: 0.0004, cacheReadPer1k: 0.000025, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.3-codex', inputPer1k: 0.00175, outputPer1k: 0.014, cacheReadPer1k: 0.000175, currency: 'USD' },
  { provider: 'openai', model: 'codex-4o', inputPer1k: 0.00175, outputPer1k: 0.014, cacheReadPer1k: 0.000175, currency: 'USD' },
  { provider: 'openai', model: 'codex-4o-mini', inputPer1k: 0.00075, outputPer1k: 0.0045, cacheReadPer1k: 0.000075, currency: 'USD' },
  { provider: 'openai', model: 'gpt-5.2', inputPer1k: 0.00175, outputPer1k: 0.014, cacheReadPer1k: 0.000175, currency: 'USD' }, // developers.openai.com/api/docs/pricing (2026-11-02)
  { provider: 'openai', model: 'o3', inputPer1k: 0.002, outputPer1k: 0.008, currency: 'USD' },
  { provider: 'openai', model: 'o4-mini', inputPer1k: 0.004, outputPer1k: 0.016, cacheReadPer1k: 0.001, currency: 'USD' },
  // Google — Gemini 4 Argon and Carbon $4/$20/$0.20 per MTok from 2026-12-01, after the introductory rates (PAN-4555, PAN-6079)
  { provider: 'google', model: 'gemini-4-argon', inputPer1k: 0.004, outputPer1k: 0.020, cacheReadPer1k: 0.0002, currency: 'USD' },
  { provider: 'google', model: 'gemini-4-carbon', inputPer1k: 0.004, outputPer1k: 0.020, cacheReadPer1k: 0.0002, currency: 'USD' },
  // Gemini 4 Neon $3/$15/$0.15 and Hydrogen $1.50/$7.50/$0.075 per MTok (aistudio.google.com/docs/pricing, 2026-11-21)
  { provider: 'google', model: 'gemini-4-neon', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.00015, currency: 'USD' },
  { provider: 'google', model: 'gemini-4-hydrogen', inputPer1k: 0.0015, outputPer1k: 0.0075, cacheReadPer1k: 0.000075, currency: 'USD' },
  // Gemini Helium $1.50/$7.50/$0.075 per MTok (aistudio.google.com/docs/pricing, 2026-12-29)
  { provider: 'google', model: 'gemini-helium', inputPer1k: 0.0015, outputPer1k: 0.0075, cacheReadPer1k: 0.000075, currency: 'USD' },
  // Gemini 3.8 / 3.6 Flash: $0.75/$3.75/$0.075 per MTok through 2026-12-31; from 2027-01-01 $1.50/$7.50/$0.15.
  { provider: 'google', model: 'gemini-3.8-flash', inputPer1k: 0.00075, outputPer1k: 0.00375, cacheReadPer1k: 0.000075, currency: 'USD' },
  { provider: 'google', model: 'gemini-3.6-flash', inputPer1k: 0.00075, outputPer1k: 0.00375, cacheReadPer1k: 0.000075, currency: 'USD' },
  { provider: 'google', model: 'gemini-3.5-flash-lite', inputPer1k: 0.0003, outputPer1k: 0.0025, cacheReadPer1k: 0.00003, currency: 'USD' },
  { provider: 'google', model: 'gemini-3.1-pro-preview', inputPer1k: 0.002, outputPer1k: 0.012, currency: 'USD' },
  { provider: 'google', model: 'gemini-3-flash-preview', inputPer1k: 0.0005, outputPer1k: 0.003, cacheReadPer1k: 0.00005, currency: 'USD' },
  { provider: 'google', model: 'gemini-3.1-flash-lite-preview', inputPer1k: 0.00025, outputPer1k: 0.0015, currency: 'USD' },
  { provider: 'google', model: 'gemini-3.1-flash-lite', inputPer1k: 0.00025, outputPer1k: 0.0015, cacheReadPer1k: 0.000025, currency: 'USD' },
  // Moonshot AI (Kimi)
  { provider: 'custom', model: 'kimi-for-coding', inputPer1k: 0.0006, outputPer1k: 0.002, cacheReadPer1k: 0.00006, cacheWrite5mPer1k: 0.00075, currency: 'USD' },
  { provider: 'custom', model: 'kimi-k2.6', inputPer1k: 0.0006, outputPer1k: 0.002, cacheReadPer1k: 0.00006, cacheWrite5mPer1k: 0.00075, currency: 'USD' },
  { provider: 'custom', model: 'kimi-k2.5', inputPer1k: 0.0006, outputPer1k: 0.002, cacheReadPer1k: 0.00006, cacheWrite5mPer1k: 0.00075, currency: 'USD' },
  // MiniMax ($0.30/M input, $1.20/M output)
  { provider: 'custom', model: 'minimax-m2.7', inputPer1k: 0.0003, outputPer1k: 0.0012, currency: 'USD' },
  { provider: 'custom', model: 'minimax-m2.7-highspeed', inputPer1k: 0.0003, outputPer1k: 0.0012, currency: 'USD' },
  { provider: 'custom', model: 'MiniMax-M2.7', inputPer1k: 0.0003, outputPer1k: 0.0012, currency: 'USD' },
  { provider: 'custom', model: 'MiniMax-M2.7-highspeed', inputPer1k: 0.0003, outputPer1k: 0.0012, currency: 'USD' },
  { provider: 'custom', model: 'MiniMax-M3', inputPer1k: 0.0003, outputPer1k: 0.0012, currency: 'USD' },
  // MiniMax M4 (platform.minimax.io/docs/guides/pricing, 2026-12-29). Highspeed first: getPricing prefix-matches in table order.
  { provider: 'custom', model: 'MiniMax-M4-Highspeed', inputPer1k: 0.0016, outputPer1k: 0.0062, cacheReadPer1k: 0.0001, currency: 'USD' },
  { provider: 'custom', model: 'MiniMax-M4', inputPer1k: 0.0008, outputPer1k: 0.0031, cacheReadPer1k: 0.00005, currency: 'USD' },
  // MiniMax M3.1 Flash (platform.minimax.io/docs/guides/pricing): $0.15/M in, $0.60/M out, $0.015/M cache read
  { provider: 'custom', model: 'MiniMax-M3.1-Flash', inputPer1k: 0.00015, outputPer1k: 0.0006, cacheReadPer1k: 0.000015, currency: 'USD' },
  // Xiaomi MiMo V2.6 (mimo.mi.com/docs/en-US/price/pay-as-you-go, real-time)
  { provider: 'custom', model: 'mimo-v2.6-pro', inputPer1k: 0.000435, outputPer1k: 0.00087, cacheReadPer1k: 0.0000036, currency: 'USD' },
  { provider: 'custom', model: 'mimo-v2.6-flash', inputPer1k: 0.00014, outputPer1k: 0.00028, cacheReadPer1k: 0.0000028, currency: 'USD' },
  { provider: 'custom', model: 'mimo-v2.6-pro-ultraspeed', inputPer1k: 0.00435, outputPer1k: 0.0087, cacheReadPer1k: 0.000036, currency: 'USD' },
  // Groq (console.groq.com/docs/models, 2026-12-29). Keys keep the vendor prefix.
  // Qwen3.8 27B has no published cached rate, so cached input costs the input rate.
  { provider: 'custom', model: 'openai/gpt-oss-120b', inputPer1k: 0.00033, outputPer1k: 0.00071, cacheReadPer1k: 0.00017, currency: 'USD' },
  { provider: 'custom', model: 'openai/gpt-oss-20b', inputPer1k: 0.00017, outputPer1k: 0.00036, cacheReadPer1k: 0.00009, currency: 'USD' },
  { provider: 'custom', model: 'qwen/qwen3.8-27b', inputPer1k: 0.0008, outputPer1k: 0.004, cacheReadPer1k: 0.0008, currency: 'USD' },
  // Cerebras gpt-oss-120b (inference-docs.cerebras.ai/models/openai-oss)
  { provider: 'custom', model: 'gpt-oss-120b', inputPer1k: 0.00035, outputPer1k: 0.00075, currency: 'USD' },
  // Cerebras Qwen 3.8 27B and Inkling 2 Small (inference-docs.cerebras.ai, 2026-12-29); no published cached rate.
  { provider: 'custom', model: 'qwen-3.8-27b', inputPer1k: 0.00099, outputPer1k: 0.00149, cacheReadPer1k: 0.00099, currency: 'USD' },
  { provider: 'custom', model: 'inkling-2-small', inputPer1k: 0.00019, outputPer1k: 0.0015, cacheReadPer1k: 0.00019, currency: 'USD' },
  // Mistral Large 4 (docs.mistral.ai/models/mistral-large-4-0)
  { provider: 'custom', model: 'mistral-large-4-0', inputPer1k: 0.0007, outputPer1k: 0.0021, cacheReadPer1k: 0.00007, currency: 'USD' },
  // Mistral 5 Flash and Nano, Public Preview (docs.mistral.ai/models, 2026-12-29)
  { provider: 'custom', model: 'mistral-5-flash', inputPer1k: 0.00021, outputPer1k: 0.0006, cacheReadPer1k: 0.000025, currency: 'USD' },
  { provider: 'custom', model: 'mistral-5-nano', inputPer1k: 0.000105, outputPer1k: 0.0003, cacheReadPer1k: 0.0000125, currency: 'USD' },
  // Grok 5 beta (docs.grok.com/docs/models, 2027-01-02): half the list price during the beta.
  // The rate from 256K prompt tokens on is the tier in calculateCost.
  { provider: 'custom', model: 'grok-5-beta', inputPer1k: 0.001, outputPer1k: 0.003, cacheReadPer1k: 0.0001, currency: 'USD' },
  // xAI Grok (docs.x.ai/docs/models). <200K-prompt rates; the >=200K double rate is in capability notes.
  // grok-4.7-build-fast sits above grok-4.7: getPricing prefix-matches in table order.
  // 4.7-build-fast and 4.6 rates verified against Grok's costUsdTicks (PAN-5078); 4.5 is within 0.3%.
  { provider: 'custom', model: 'grok-4.7-build-fast', inputPer1k: 0.004, outputPer1k: 0.012, cacheReadPer1k: 0.001, currency: 'USD' },
  { provider: 'custom', model: 'grok-4.7', inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0005, currency: 'USD' },
  { provider: 'custom', model: 'grok-4.6', inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0005, currency: 'USD' },
  { provider: 'custom', model: 'grok-4.5', inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0005, currency: 'USD' },
  { provider: 'custom', model: 'grok-4.3', inputPer1k: 0.00125, outputPer1k: 0.0025, cacheReadPer1k: 0.0002, currency: 'USD' },
  // Z.AI GLM, verified 2026-11-02 against docs.z.ai/guides/overview/pricing (cached-input storage is limited-time free).
  // GLM-5.4 verified 2026-12-29.
  { provider: 'custom', model: 'glm-5.4', inputPer1k: 0.0014, outputPer1k: 0.0044, cacheReadPer1k: 0.00026, currency: 'USD' },
  { provider: 'custom', model: 'glm-5.3-flashx', inputPer1k: 0.00037, outputPer1k: 0.00125, cacheReadPer1k: 0.000075, currency: 'USD' },
  { provider: 'custom', model: 'glm-5.3-flash', inputPer1k: 0.00015, outputPer1k: 0.0005, cacheReadPer1k: 0.00003, currency: 'USD' },
  { provider: 'custom', model: 'glm-5.3', inputPer1k: 0.0014, outputPer1k: 0.0044, cacheReadPer1k: 0.00026, currency: 'USD' },
  { provider: 'custom', model: 'glm-5.2', inputPer1k: 0.0014, outputPer1k: 0.0044, cacheReadPer1k: 0.00026, currency: 'USD' },
  { provider: 'custom', model: 'glm-5.1', inputPer1k: 0.0014, outputPer1k: 0.0044, cacheReadPer1k: 0.00026, currency: 'USD' },
  { provider: 'custom', model: 'glm-4.7-flash', inputPer1k: 0, outputPer1k: 0, currency: 'USD' }, // free tier
  { provider: 'custom', model: 'glm-4.7', inputPer1k: 0.0006, outputPer1k: 0.0022, cacheReadPer1k: 0.00011, currency: 'USD' },
  // Alibaba DashScope Qwen, Singapore (ap-southeast-1), verified 2026-11-02 against
  // alibabacloud.com/help/en/model-studio/model-pricing. The pi reconciler maps dashscope → custom.
  // qwen3.7-plus: ≤256K-input rate, shown as a limited-time 20% discount; 256K–1M input is $1.20/$4.80.
  // qwen4-max: Alibaba prints no cached rate (read again 2026-12-30: only in the signed-in console),
  // so cached input costs the input rate. See docs/MODEL-CONTEXT-AUDIT.md.
  { provider: 'custom', model: 'qwen4-max', inputPer1k: 0.0015, outputPer1k: 0.0045, cacheReadPer1k: 0.0015, currency: 'USD' },
  { provider: 'custom', model: 'qwen3.8-max', inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.00025, currency: 'USD' },
  { provider: 'custom', model: 'qwen3.8-flash', inputPer1k: 0.00015, outputPer1k: 0.00047, currency: 'USD' },
  { provider: 'custom', model: 'qwen3.7-max', inputPer1k: 0.0025, outputPer1k: 0.0075, currency: 'USD' },
  { provider: 'custom', model: 'qwen3.7-plus', inputPer1k: 0.0004, outputPer1k: 0.0016, currency: 'USD' },
  // Moonshot Kimi K2.7 Code (platform.moonshot.ai/docs/pricing/chat):
  // $0.95/M in (cache-miss), $4.00/M out, $0.19/M in (cache-hit). PAN-1935.
  { provider: 'custom', model: 'kimi-k2.7-code', inputPer1k: 0.00095, outputPer1k: 0.004, cacheReadPer1k: 0.00019, currency: 'USD' },
  // Kimi K3.1 Pro (coding id + platform id; bareKimiModel() strips 'kimi-code/'):
  // $2/M cache-miss input, $10/M output, $0.20/M cache-hit, $2/M 5m cache write.
  // Highspeed: $4/M input, $20/M output, $0.20/M cache-hit. Source was third-party;
  // verify against https://platform.moonshot.ai/docs/pricing.
  { provider: 'custom', model: 'k3.1-pro', inputPer1k: 0.002, outputPer1k: 0.01, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.002, currency: 'USD' },
  { provider: 'custom', model: 'k3.1-pro-highspeed', inputPer1k: 0.004, outputPer1k: 0.02, cacheReadPer1k: 0.0002, currency: 'USD' },
  { provider: 'custom', model: 'kimi-k3.1-pro', inputPer1k: 0.002, outputPer1k: 0.01, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.002, currency: 'USD' },
  { provider: 'custom', model: 'kimi-k3.1-pro-highspeed', inputPer1k: 0.004, outputPer1k: 0.02, cacheReadPer1k: 0.0002, currency: 'USD' },
  // Kimi K3.2 Flash, coding id and platform id (platform.kimi.ai/docs/pricing, 2026-12-29).
  // Above k3: getPricing prefix-matches in table order.
  { provider: 'custom', model: 'k3.2-flash', inputPer1k: 0.0003, outputPer1k: 0.0012, cacheReadPer1k: 0.000006, currency: 'USD' },
  { provider: 'custom', model: 'kimi-k3.2-flash', inputPer1k: 0.0003, outputPer1k: 0.0012, cacheReadPer1k: 0.000006, currency: 'USD' },
  // Kimi K3 coding endpoint aliases: $3/M cache-miss input, $15/M output,
  // $0.30/M cache-hit input. Both aliases share pricing; only context differs.
  { provider: 'custom', model: 'k3', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.0003, currency: 'USD' },
  { provider: 'custom', model: 'k3[1m]', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.0003, currency: 'USD' },
  // PAN-1837: native kimi-code CLI aliases (bareKimiModel() strips the
  // 'kimi-code/' prefix before this lookup). k3-256k is the same K3 model at a
  // smaller context tier — shares k3's per-token pricing (only context
  // differs, same as k3/k3[1m] above). kimi-for-coding-highspeed has no
  // published rate yet; reuses kimi-for-coding's until Moonshot publishes one
  // — flag for correction rather than silently recording $0.
  { provider: 'custom', model: 'k3-256k', inputPer1k: 0.003, outputPer1k: 0.015, cacheReadPer1k: 0.0003, currency: 'USD' },
  { provider: 'custom', model: 'kimi-for-coding-highspeed', inputPer1k: 0.0006, outputPer1k: 0.002, cacheReadPer1k: 0.00006, cacheWrite5mPer1k: 0.00075, currency: 'USD' },
  // QuantumLlama (synthetic benchmark provider, PAN-3252; benchmarks/specs/quantumllama.md):
  // ql-reason-70b $8/M in, $24/M out; ql-swift-8b $2/M in, $6/M out; ql-nano-1b $0.40/M in, $1.20/M out.
  { provider: 'custom', model: 'ql-reason-70b', inputPer1k: 0.008, outputPer1k: 0.024, cacheReadPer1k: 0.0008, cacheWrite5mPer1k: 0.010, currency: 'USD' },
  { provider: 'custom', model: 'ql-swift-8b', inputPer1k: 0.002, outputPer1k: 0.006, cacheReadPer1k: 0.0002, cacheWrite5mPer1k: 0.0025, currency: 'USD' },
  { provider: 'custom', model: 'ql-nano-1b', inputPer1k: 0.0004, outputPer1k: 0.0012, cacheReadPer1k: 0.00004, cacheWrite5mPer1k: 0.0005, currency: 'USD' },
];

// ============== Cost Calculation ==============

/** Above this many input tokens in one call, `calculateCost` takes other prices for these models. */
export const LONG_CONTEXT_ABOVE: Readonly<Record<string, number>> = { 'claude-sonnet-4': 200_000, 'claude-haiku-5-5': 100_000, 'muse-ember-1.0': 200_000, 'grok-5-beta': 255_999 };

/**
 * Calculate cost for token usage
 */
export function calculateCost(usage: TokenUsage, pricing: ModelPricing): number {
  let cost = 0;
  let inputMultiplier = 1;
  let outputMultiplier = 1;
  let cacheMultiplier = 1;

  // Long-context pricing tiers, keyed on total input tokens:
  // inputTokens + cacheReadTokens + cacheWriteTokens.
  // Sonnet 4.6, Sonnet 5, Sonnet 5.5 and Sonnet 5.6 include their full 1M context at standard pricing.
  const totalInputTokens = usage.inputTokens
    + (usage.cacheReadTokens || 0)
    + (usage.cacheWriteTokens || 0);

  // Retired Sonnet 4 (>200K): input and output only; cache rates are unchanged.
  const long = totalInputTokens > (LONG_CONTEXT_ABOVE[pricing.model] ?? Infinity);
  if (pricing.model === 'claude-sonnet-4' && long) {
    inputMultiplier = 2;    // $6/MTok vs $3/MTok
    outputMultiplier = 1.5; // $22.50/MTok vs $15/MTok
  }

  // Haiku 5.5 (>100K): every component, cache reads and writes included, costs
  // 5x the <=100K row ($0.50/$2.50 in/out, $0.05 read, $0.625/$1 write per MTok).
  if (pricing.model === 'claude-haiku-5-5' && long) {
    inputMultiplier = 5;
    outputMultiplier = 5;
    cacheMultiplier = 5;
  }

  // Muse Ember (>200K): Meta bills the whole request at 3x every component
  // ($0.30/$1.50 in/out, $0.012 cached per MTok against $0.10/$0.50/$0.004).
  if (pricing.model === 'muse-ember-1.0' && long) {
    inputMultiplier = 3;
    outputMultiplier = 3;
    cacheMultiplier = 3;
  }

  // Grok 5 beta: "from 256K prompt tokens on", so 256,000 is already the higher rate. xAI bills
  // the whole request at 2x every component ($2/$6 in/out, $0.20 cached per MTok).
  if (pricing.model === 'grok-5-beta' && long) {
    inputMultiplier = 2;
    outputMultiplier = 2;
    cacheMultiplier = 2;
  }

  // Input tokens
  cost += (usage.inputTokens / 1000) * pricing.inputPer1k * inputMultiplier;

  // Output tokens
  cost += (usage.outputTokens / 1000) * pricing.outputPer1k * outputMultiplier;

  // Cache read tokens (only the Haiku 5.5, Muse Ember and Grok 5 tiers above multiply them)
  if (usage.cacheReadTokens && pricing.cacheReadPer1k) {
    cost += (usage.cacheReadTokens / 1000) * pricing.cacheReadPer1k * cacheMultiplier;
  }

  // Cache write tokens - use TTL-appropriate pricing
  if (usage.cacheWriteTokens && usage.cacheWrite1hTokens !== undefined) {
    const rate5m = pricing.cacheWrite5mPer1k ?? 0;
    const rate1h = pricing.cacheWrite1hPer1k ?? rate5m;
    const written1h = Math.min(usage.cacheWrite1hTokens, usage.cacheWriteTokens);
    cost += ((written1h * rate1h + (usage.cacheWriteTokens - written1h) * rate5m) / 1000) * cacheMultiplier;
  } else if (usage.cacheWriteTokens) {
    const ttl = usage.cacheTTL || '5m';
    const cacheWritePrice = ttl === '1h'
      ? pricing.cacheWrite1hPer1k
      : pricing.cacheWrite5mPer1k;
    if (cacheWritePrice) {
      cost += (usage.cacheWriteTokens / 1000) * cacheWritePrice * cacheMultiplier;
    }
  }

  return Math.round(cost * 1000000) / 1000000; // Round to 6 decimal places
}

/**
 * Get pricing for a model
 */
export function getPricing(provider: AIProvider, model: string): ModelPricing | null {
  // Try exact match first
  let pricing = DEFAULT_PRICING.find(
    p => p.provider === provider && p.model === model
  );

  if (!pricing) {
    // Try partial match (e.g., "claude-sonnet-4-20250101" matches "claude-sonnet-4")
    pricing = DEFAULT_PRICING.find(
      p => p.provider === provider && model.startsWith(p.model)
    );
  }

  return pricing || null;
}

// ============== Cost Logging ==============

function getCostFile(date: string): string {
  return join(COSTS_DIR, `costs-${date}.jsonl`);
}

function getCurrentDateString(): string {
  return new Date().toISOString().split('T')[0];
}

// ============== Cost Reading ==============

/**
 * Read cost entries for a date range
 */
function readCostsSync(startDate: string, endDate: string): CostEntry[] {
  const entries: CostEntry[] = [];

  const start = new Date(startDate);
  const end = new Date(endDate);

  for (let date = start; date <= end; date.setDate(date.getDate() + 1)) {
    const dateStr = date.toISOString().split('T')[0];
    const costFile = getCostFile(dateStr);

    if (existsSync(costFile)) {
      const content = readFileSync(costFile, 'utf-8');
      const lines = content.split('\n').filter(line => line.trim());

      for (const line of lines) {
        try {
          entries.push(JSON.parse(line));
        } catch {
          // Skip invalid entries
        }
      }
    }
  }

  return entries;
}

/**
 * Read costs for today
 */
export function readTodayCosts(): CostEntry[] {
  const today = getCurrentDateString();
  return readCostsSync(today, today);
}

/**
 * Read costs for an issue
 */
export function readIssueCosts(issueId: string, days: number = 30): CostEntry[] {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - days);

  const allCosts = readCostsSync(
    start.toISOString().split('T')[0],
    end.toISOString().split('T')[0]
  );

  return allCosts.filter(entry => entry.issueId === issueId);
}

// ============== Cost Aggregation ==============

/**
 * Calculate cost summary for a set of entries
 */
export function summarizeCosts(entries: CostEntry[]): CostSummary {
  const summary: CostSummary = {
    totalCost: 0,
    currency: 'USD',
    period: {
      start: entries[0]?.timestamp || new Date().toISOString(),
      end: entries[entries.length - 1]?.timestamp || new Date().toISOString(),
    },
    byProvider: {} as Record<AIProvider, number>,
    byModel: {},
    byIssue: {},
    byFeature: {},
    entryCount: entries.length,
    totalTokens: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };

  for (const entry of entries) {
    summary.totalCost += entry.cost;

    // By provider
    summary.byProvider[entry.provider] =
      (summary.byProvider[entry.provider] || 0) + entry.cost;

    // By model
    summary.byModel[entry.model] =
      (summary.byModel[entry.model] || 0) + entry.cost;

    // By issue
    if (entry.issueId) {
      summary.byIssue[entry.issueId] =
        (summary.byIssue[entry.issueId] || 0) + entry.cost;
    }

    // By feature
    if (entry.featureId) {
      summary.byFeature[entry.featureId] =
        (summary.byFeature[entry.featureId] || 0) + entry.cost;
    }

    // Tokens
    summary.totalTokens.input += entry.usage.inputTokens;
    summary.totalTokens.output += entry.usage.outputTokens;
    summary.totalTokens.cacheRead += entry.usage.cacheReadTokens || 0;
    summary.totalTokens.cacheWrite += entry.usage.cacheWriteTokens || 0;
  }

  // Total includes all token types
  summary.totalTokens.total = summary.totalTokens.input
    + summary.totalTokens.output
    + summary.totalTokens.cacheRead
    + summary.totalTokens.cacheWrite;
  summary.totalCost = Math.round(summary.totalCost * 100) / 100;

  return summary;
}

/**
 * Get daily cost summary
 */
export function getDailySummary(date?: string): CostSummary {
  const targetDate = date || getCurrentDateString();
  const entries = readCostsSync(targetDate, targetDate);
  return summarizeCosts(entries);
}

/**
 * Get weekly cost summary
 */
export function getWeeklySummary(): CostSummary {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 7);

  const entries = readCostsSync(
    start.toISOString().split('T')[0],
    end.toISOString().split('T')[0]
  );

  return summarizeCosts(entries);
}

/**
 * Get monthly cost summary
 */
export function getMonthlySummary(): CostSummary {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 30);

  const entries = readCostsSync(
    start.toISOString().split('T')[0],
    end.toISOString().split('T')[0]
  );

  return summarizeCosts(entries);
}

// ============== Cost Budgets ==============

const BUDGETS_FILE = join(COSTS_DIR, 'budgets.json');

function loadBudgets(): CostBudget[] {
  if (!existsSync(BUDGETS_FILE)) {
    return [];
  }

  try {
    const content = readFileSync(BUDGETS_FILE, 'utf-8');
    return JSON.parse(content);
  } catch {
    return [];
  }
}

function saveBudgets(budgets: CostBudget[]): void {
  mkdirSync(COSTS_DIR, { recursive: true });
  writeFileSync(BUDGETS_FILE, JSON.stringify(budgets, null, 2));
}

/**
 * Create a cost budget
 */
export function createBudget(budget: Omit<CostBudget, 'id' | 'spent'>): CostBudget {
  const budgets = loadBudgets();

  const newBudget: CostBudget = {
    ...budget,
    id: `budget-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    spent: 0,
  };

  budgets.push(newBudget);
  saveBudgets(budgets);

  return newBudget;
}

/**
 * Get a budget by ID
 */
function getBudgetSync(id: string): CostBudget | null {
  const budgets = loadBudgets();
  return budgets.find(b => b.id === id) || null;
}

/**
 * Get all budgets
 */
export function getAllBudgets(): CostBudget[] {
  return loadBudgets();
}

/**
 * Check budget status
 */
export function checkBudget(id: string): {
  budget: CostBudget | null;
  remaining: number;
  percentUsed: number;
  exceeded: boolean;
  alert: boolean;
} {
  const budget = getBudgetSync(id);

  if (!budget) {
    return {
      budget: null,
      remaining: 0,
      percentUsed: 0,
      exceeded: false,
      alert: false,
    };
  }

  const remaining = budget.limit - budget.spent;
  const percentUsed = budget.spent / budget.limit;

  return {
    budget,
    remaining,
    percentUsed,
    exceeded: percentUsed >= 1,
    alert: percentUsed >= budget.alertThreshold,
  };
}

/**
 * Delete a budget
 */
export function deleteBudget(id: string): boolean {
  const budgets = loadBudgets();
  const index = budgets.findIndex(b => b.id === id);

  if (index === -1) return false;

  budgets.splice(index, 1);
  saveBudgets(budgets);

  return true;
}

// ============== Reports ==============

/**
 * Generate a cost report
 */
export function generateReport(startDate: string, endDate: string): string {
  const entries = readCostsSync(startDate, endDate);
  const summary = summarizeCosts(entries);

  const lines: string[] = [
    '# Cost Report',
    '',
    `**Period:** ${startDate} to ${endDate}`,
    '',
    '## Summary',
    '',
    `- **Total Cost:** ${formatDisplayCost(summary.totalCost)}`,
    `- **Total Entries:** ${summary.entryCount}`,
    `- **Total Tokens:** ${summary.totalTokens.total.toLocaleString()}`,
    `  - Input: ${summary.totalTokens.input.toLocaleString()}`,
    `  - Output: ${summary.totalTokens.output.toLocaleString()}`,
    '',
    '## By Provider',
    '',
  ];

  for (const [provider, cost] of Object.entries(summary.byProvider)) {
    lines.push(`- **${provider}:** ${formatDisplayCost(cost)}`);
  }

  lines.push('');
  lines.push('## By Model');
  lines.push('');

  for (const [model, cost] of Object.entries(summary.byModel)) {
    lines.push(`- **${model}:** ${formatDisplayCost(cost)}`);
  }

  if (Object.keys(summary.byIssue).length > 0) {
    lines.push('');
    lines.push('## By Issue');
    lines.push('');

    const sortedIssues = Object.entries(summary.byIssue)
      .sort(([, a], [, b]) => b - a);

    for (const [issue, cost] of sortedIssues.slice(0, 10)) {
      lines.push(`- **${issue}:** ${formatDisplayCost(cost)}`);
    }
  }

  return lines.join('\n');
}
