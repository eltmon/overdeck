/**
 * What one Claude API request used (PAN-7459): the request itself and every
 * advisor call made inside it.
 *
 * `usage.iterations` lists `message` and `advisor_message` entries. The
 * top-level token counts are the sum of the `message` entries; an
 * `advisor_message` has its own model and is in no total. The top-level
 * `cache_creation` (how long each cache write lives) covers only the first
 * entry, so the split is summed over the `message` entries.
 *
 * Leaf module: imports only `../cost.js`, because the cost hook bundle inlines it.
 */
import type { AIProvider, TokenUsage } from '../cost.js';

export interface ClaudeUsageCounts {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null;
}

export interface ClaudeUsage extends ClaudeUsageCounts {
  iterations?: Array<ClaudeUsageCounts & { type?: string; model?: string }> | null;
}

export interface ClaudeUsagePart {
  advisor: boolean;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` written for 1 hour; null when the transcript does not say. */
  cacheWrite1h: number | null;
  /** What the model received in the last `message` entry: input, cache reads and cache writes. */
  contextTokens: number;
}

function contextOf(counts: ClaudeUsageCounts): number {
  return (counts.input_tokens || 0) + (counts.cache_read_input_tokens || 0) + (counts.cache_creation_input_tokens || 0);
}

function part(
  advisor: boolean,
  model: string,
  counts: ClaudeUsageCounts,
  splits: ClaudeUsageCounts[],
  contextTokens: number,
): ClaudeUsagePart {
  const cacheWrite = counts.cache_creation_input_tokens || 0;
  const known = splits.filter((entry) => entry.cache_creation);
  const written1h = known.reduce((sum, entry) => sum + (entry.cache_creation?.ephemeral_1h_input_tokens || 0), 0);
  return {
    advisor,
    model,
    input: counts.input_tokens || 0,
    output: counts.output_tokens || 0,
    cacheRead: counts.cache_read_input_tokens || 0,
    cacheWrite,
    cacheWrite1h: cacheWrite === 0 ? 0 : known.length === 0 ? null : Math.min(written1h, cacheWrite),
    contextTokens,
  };
}

/** The request first, then its advisor calls in order. `model` is the request's model. */
export function claudeUsageParts(model: string, usage: ClaudeUsage): ClaudeUsagePart[] {
  const iterations = usage.iterations ?? [];
  const messages = iterations.filter((entry) => entry.type === 'message');
  const withSplit = messages.filter((entry) => entry.cache_creation);
  return [
    part(false, model, usage, withSplit.length > 0 ? withSplit : [usage], contextOf(messages.at(-1) ?? usage)),
    ...iterations
      .filter((entry) => entry.type === 'advisor_message')
      .map((entry) => part(true, entry.model || model, entry, [entry], contextOf(entry))),
  ];
}

/** The part's tokens for `calculateCost`; an unknown duration counts as a 5-minute write. */
export function claudePartTokens(usage: ClaudeUsagePart): TokenUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    ...(usage.cacheWrite1h === null ? { cacheTTL: '5m' as const } : { cacheWrite1hTokens: usage.cacheWrite1h }),
  };
}

/** The provider of a model named in a Claude Code transcript; routed models keep their own provider. */
export function claudeProviderOf(model: string): AIProvider {
  if (model.includes('gpt')) return 'openai';
  if (model.includes('gemini')) return 'google';
  if (model.includes('kimi') || model.toLowerCase().startsWith('minimax')) return 'custom';
  return 'anthropic';
}
