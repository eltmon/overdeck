import { describe, expect, it } from 'vitest';

import { claudePartTokens, claudeProviderOf, claudeUsageParts, type ClaudeUsage, type ClaudeUsageCounts } from '../claude-usage.js';

function counts(input: number, output: number, cacheRead: number, write5m: number, write1h: number): ClaudeUsageCounts {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: write5m + write1h,
    cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
  };
}

const first = { type: 'message', ...counts(2, 55, 1000, 0, 300) };
const advisor = { type: 'advisor_message', model: 'claude-fable-5-2', ...counts(5000, 600, 0, 40, 60) };
const last = { type: 'message', ...counts(3, 45, 1300, 100, 50) };

/** The top level as Claude Code writes it: summed tokens, but only the first entry's split. */
const twoSteps: ClaudeUsage = {
  ...counts(5, 100, 2300, 100, 350),
  cache_creation: first.cache_creation,
  iterations: [first, advisor, last],
};

describe('claudeUsageParts', () => {
  it('sums the 1-hour writes over the message entries, where the top-level split is short', () => {
    const [request] = claudeUsageParts('claude-opus-5-6', twoSteps);
    expect(request).toMatchObject({
      advisor: false, model: 'claude-opus-5-6', input: 5, output: 100, cacheRead: 2300, cacheWrite: 450, cacheWrite1h: 350,
    });
  });

  it('returns an advisor call as its own part with its own model and split', () => {
    const parts = claudeUsageParts('claude-opus-5-6', twoSteps);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({
      advisor: true, model: 'claude-fable-5-2', input: 5000, output: 600, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 60,
    });
  });

  it('takes the context from the last message entry only', () => {
    expect(claudeUsageParts('claude-opus-5-6', twoSteps)[0]!.contextTokens).toBe(3 + 1300 + 150);
  });

  it('ignores entries of another type', () => {
    const usage = { ...twoSteps, iterations: [...twoSteps.iterations!, { type: 'compaction', ...counts(9, 9, 9, 9, 9) }] };
    expect(claudeUsageParts('claude-opus-5-6', usage)).toEqual(claudeUsageParts('claude-opus-5-6', twoSteps));
  });

  it.each([['without iterations', undefined], ['with empty iterations', []]])('falls back to the top level %s', (_name, iterations) => {
    const parts = claudeUsageParts('claude-opus-4-7', { ...counts(2, 10, 500, 30, 70), iterations });
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ cacheWrite: 100, cacheWrite1h: 70, contextTokens: 602 });
  });

  it('returns null when no split is recorded, and 0 when nothing was written', () => {
    expect(claudeUsageParts('m', { input_tokens: 1, cache_creation_input_tokens: 100 })[0]!.cacheWrite1h).toBeNull();
    expect(claudeUsageParts('m', { input_tokens: 1 })[0]!.cacheWrite1h).toBe(0);
  });

  it('never reports more 1-hour tokens than were written', () => {
    const usage = { ...counts(1, 1, 0, 0, 10), cache_creation: { ephemeral_1h_input_tokens: 99 } };
    expect(claudeUsageParts('m', usage)[0]!.cacheWrite1h).toBe(10);
  });
});

describe('claudePartTokens', () => {
  it('carries the 1-hour part, or the 5-minute default when the duration is unknown', () => {
    const [known] = claudeUsageParts('m', counts(1, 2, 3, 4, 5));
    expect(claudePartTokens(known!)).toEqual({
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 9, cacheWrite1hTokens: 5,
    });
    expect(claudePartTokens({ ...known!, cacheWrite1h: null })).toMatchObject({ cacheWriteTokens: 9, cacheTTL: '5m' });
  });
});

describe('claudeProviderOf', () => {
  it.each([
    ['claude-opus-5-6', 'anthropic'], ['gpt-5.5', 'openai'], ['gemini-3-pro', 'google'], ['kimi-k3', 'custom'], ['MiniMax-M3', 'custom'],
  ])('%s is %s', (model, provider) => {
    expect(claudeProviderOf(model)).toBe(provider);
  });
});
