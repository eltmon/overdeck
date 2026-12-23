import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as smartCompaction from '../../../src/lib/conversations/smart-compaction.js';

const { generateSummaryFromPrompt, truncateHeadTail, getChunkBudgetChars } = smartCompaction;

const OVERFLOW_ERROR = new Error(
  'Summary generation failed: {"result":"Prompt is too long","terminal_reason":"blocking_limit"}',
);

describe('truncateHeadTail', () => {
  it('returns short input unchanged', () => {
    expect(truncateHeadTail('hello', 100)).toBe('hello');
  });

  it('preserves head and tail with an elision marker and reports truncated count', () => {
    const input = 'A'.repeat(50) + 'B'.repeat(50) + 'C'.repeat(50);
    const ceiling = 80;
    const result = truncateHeadTail(input, ceiling);

    expect(result).toContain('[... 70 characters truncated ...]');
    expect(result.startsWith('A'.repeat(40))).toBe(true);
    expect(result.endsWith('C'.repeat(40))).toBe(true);
    expect(result.length).toBeLessThanOrEqual(
      ceiling + '[... 70 characters truncated ...]'.length,
    );
  });
});

describe('generateSummaryFromPrompt', () => {
  let runModelSummarySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    runModelSummarySpy = vi.spyOn(smartCompaction, 'runModelSummary');
  });

  afterEach(() => {
    runModelSummarySpy.mockRestore();
  });

  it('truncates head+tail and retries once on context overflow', async () => {
    runModelSummarySpy
      .mockImplementationOnce(() => Promise.reject(OVERFLOW_ERROR))
      .mockImplementationOnce(async () => 'degraded summary');

    const serialized = 'x'.repeat(500_000);
    const previousSummary = 'prev'.repeat(10_000);
    const result = await generateSummaryFromPrompt(serialized, previousSummary, undefined, false);

    expect(result).toBe('degraded summary');
    expect(runModelSummarySpy).toHaveBeenCalledTimes(2);

    const [firstPrompt, secondPrompt] = runModelSummarySpy.mock.calls.map(
      call => call[0] as string,
    );
    expect(secondPrompt.length).toBeLessThan(firstPrompt.length);
    expect(secondPrompt).toContain('[...');
    expect(secondPrompt).toContain('x'.repeat(100));
    expect(secondPrompt).toContain('prev'.repeat(100));
  });

  it('rejects when the truncated retry also overflows', async () => {
    runModelSummarySpy.mockImplementation(() => Promise.reject(OVERFLOW_ERROR),
    );

    await expect(
      generateSummaryFromPrompt('x'.repeat(500_000), undefined, undefined, false),
    ).rejects.toThrow('blocking_limit');
    expect(runModelSummarySpy).toHaveBeenCalledTimes(2);
  });

  it('returns the first successful summary and does not retry', async () => {
    runModelSummarySpy.mockImplementation(async () => 'full summary');

    const result = await generateSummaryFromPrompt('small transcript', undefined, undefined, false);

    expect(result).toBe('full summary');
    expect(runModelSummarySpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry on non-overflow errors', async () => {
    runModelSummarySpy.mockImplementationOnce(() => Promise.reject(new Error('ENOENT: no such file')));

    await expect(
      generateSummaryFromPrompt('small transcript', undefined, undefined, false),
    ).rejects.toThrow('ENOENT');
    expect(runModelSummarySpy).toHaveBeenCalledTimes(1);
  });
});

describe('getChunkBudgetChars (PAN-4327)', () => {
  it('gives Sonnet 5.5 the same 1M-window budget as Sonnet 5', () => {
    expect(getChunkBudgetChars('claude-sonnet-5-5')).toBe(1_200_000);
    expect(getChunkBudgetChars('claude-sonnet-5')).toBe(1_200_000);
  });

  it('gives Opus 5.6 and Sonnet 5.6 the 1M-window budget (PAN-7017)', () => {
    expect(getChunkBudgetChars('claude-opus-5-6')).toBe(1_200_000);
    expect(getChunkBudgetChars('claude-sonnet-5-6')).toBe(1_200_000);
  });

  it('keeps Haiku 5.5 chunks under its 100K-token pricing tier despite the 1M window', () => {
    expect(getChunkBudgetChars('claude-haiku-5-5')).toBe(240_000);
    expect(getChunkBudgetChars('claude-haiku-5-5')).toBeLessThan(getChunkBudgetChars('claude-sonnet-5-5'));
  });

  it('falls back to the default budget for an unmodeled model', () => {
    expect(getChunkBudgetChars('some-unmodeled-model')).toBe(300_000);
  });

  // PAN-5124 FR-4: runModelSummary runs DEFAULT_SUMMARY_MODEL when no model is
  // passed, so a missing model must get that model's budget.
  it('sizes a missing model for the default summary model', () => {
    expect(getChunkBudgetChars(undefined)).toBe(getChunkBudgetChars('claude-haiku-5-5'));
    expect(getChunkBudgetChars(undefined)).toBe(240_000);
  });

  it('gives Fable 5.2 the 1M-window budget', () => {
    expect(getChunkBudgetChars('claude-fable-5-2')).toBe(1_200_000);
  });
});
