/**
 * Per-line Claude transcript cost extraction (PAN-6212 WI-1).
 *
 * Leaf module: turns one Claude transcript line into zero or one CostEvent
 * without building a whole-file string, so the streaming reconciler path
 * (claude-transcript-file.ts) can call it per line. Must not import
 * reconciler.ts.
 */

import { calculateCost, getPricing, type AIProvider, type TokenUsage } from '../cost.js';
import type { CostEvent } from './events.js';
import { observedEffortFromRecord } from '../claude-effort-transcript.js';
import type { EffortLevel } from '@overdeck/contracts';

interface TranscriptEntry {
  type?: string;
  requestId?: string;
  timestamp?: string;
  ts?: string;
  created_at?: string;
  message?: {
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
}

export interface ClaudeLineContext {
  agentId: string;
  issueId: string;
  sessionType: string;
  sessionId: string;
  launchEffort?: EffortLevel;
  /** FR-15: when the line has no requestId, use message.id. Set only for subagent transcripts. */
  messageIdFallback?: boolean;
}

/** One transcript line → its cost event, or null (not an assistant usage line, all-zero usage, or malformed JSON). */
export function extractCostEventFromLine(line: string, ctx: ClaudeLineContext): CostEvent | null {
  if (!line.trim()) return null;

  try {
    const entry = JSON.parse(line) as TranscriptEntry;

    if (entry.type !== 'assistant' || !entry.message?.usage) return null;

    const requestId: string | undefined = entry.requestId ?? (ctx.messageIdFallback ? entry.message?.id : undefined);

    const usage = entry.message.usage;
    const model = entry.message.model || 'claude-sonnet-4';
    const inputTokens = usage.input_tokens || 0;
    const outputTokens = usage.output_tokens || 0;
    const cacheReadTokens = usage.cache_read_input_tokens || 0;
    const cacheWriteTokens = usage.cache_creation_input_tokens || 0;

    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return null;

    let provider: AIProvider = 'anthropic';
    if (model.includes('gpt')) provider = 'openai';
    else if (model.includes('gemini')) provider = 'google';
    else if (model.includes('kimi')) provider = 'custom' as AIProvider;
    else if (model.toLowerCase().startsWith('minimax')) provider = 'custom' as AIProvider;

    // Strip claudish prefix for pricing lookup: "oai@gpt-5.4" → "gpt-5.4"
    const pricingModel = model.replace(/^(?:oai|cx|go)@/, '');
    const pricing = getPricing(provider, pricingModel);

    // PAN-6056: an unpriced model is recorded at $0 so read-time pricing can price it.
    const tokenUsage: TokenUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheTTL: '5m' };
    const cost = pricing ? calculateCost(tokenUsage, pricing) : 0;
    const timestamp = entry.timestamp || entry.ts || entry.created_at || new Date().toISOString();
    const effort = observedEffortFromRecord(entry) ?? ctx.launchEffort;

    return {
      ts: timestamp,
      type: 'cost',
      agentId: ctx.agentId,
      issueId: ctx.issueId,
      sessionType: ctx.sessionType,
      provider,
      model,
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      cost,
      requestId,
      sessionId: ctx.sessionId,
      ...(effort ? { effort } : {}),
      // The launch env is not recoverable from a transcript; hook events for
      // the same request id carry the real key and win the dedup (PAN-6056).
      accountKey: 'unknown',
      ...(pricing ? {} : { warnings: [{ type: 'unpriced-model' as const, provider, model, reason: 'unpriced-model' }] }),
    };
  } catch {
    return null;
  }
}

/**
 * Parse transcript content and extract cost events.
 * Only processes assistant messages with usage data and a requestId.
 */
export function extractCostEvents(
  content: string,
  agentId: string,
  issueId: string,
  sessionType: string,
  sessionId: string,
  launchEffort?: EffortLevel,
): CostEvent[] {
  const ctx: ClaudeLineContext = { agentId, issueId, sessionType, sessionId, launchEffort };
  const events: CostEvent[] = [];

  for (const line of content.split('\n')) {
    const event = extractCostEventFromLine(line, ctx);
    if (event) events.push(event);
  }

  return events;
}
