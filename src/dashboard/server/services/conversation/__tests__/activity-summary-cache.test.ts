/**
 * PAN-6479: the activity summary cache is a true LRU of scalar facts, and every
 * call — hit or miss — re-applies the recency guards at the current time.
 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ParseResult } from '../types.js';

const claudeParse = vi.hoisted(() => vi.fn<(sessionFile: string) => Promise<ParseResult>>());

vi.mock('../parser.js', () => ({ parseFromLastCompactBoundary: claudeParse }));

const {
  ACTIVITY_SUMMARY_CACHE_MAX,
  _activitySummaryCacheSizeForTests,
  _resetActivitySummaryCacheForTests,
  summarizeConversationActivity,
} = await import('../activity-summary.js');

function result(overrides: Partial<ParseResult> = {}): ParseResult {
  return {
    messages: [], workLog: [], byteOffset: 0, streaming: false, totalCost: 0, totalTokens: 0,
    latestAssistantUsage: null, observedEffort: null, contextBoundaryOffset: 0, contextActiveBytes: 0,
    pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: 0, mtimeMs: 0,
    ...overrides,
  } as unknown as ParseResult;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'overdeck-activity-cache-'));
  _resetActivitySummaryCacheForTests();
  claudeParse.mockReset();
  claudeParse.mockImplementation(async (file) => result({ mtimeMs: (await stat(file)).mtimeMs }));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

async function transcripts(count: number): Promise<string[]> {
  const files = Array.from({ length: count }, (_, i) => join(dir, `f${i}.jsonl`));
  await Promise.all(files.map((file) => writeFile(file, '{}\n')));
  return files;
}

const summarize = (file: string) => summarizeConversationActivity(file, { harness: 'claude-code' });

describe('activity summary cache (PAN-6479)', () => {
  it('evicts the least recently used entry, not the first inserted one', async () => {
    const files = await transcripts(ACTIVITY_SUMMARY_CACHE_MAX + 1);
    for (const file of files.slice(0, ACTIVITY_SUMMARY_CACHE_MAX)) await summarize(file);
    expect(_activitySummaryCacheSizeForTests()).toBe(ACTIVITY_SUMMARY_CACHE_MAX);
    expect(claudeParse).toHaveBeenCalledTimes(ACTIVITY_SUMMARY_CACHE_MAX);

    await summarize(files[0]!); // hit: f0 becomes the most recently used entry
    expect(claudeParse).toHaveBeenCalledTimes(ACTIVITY_SUMMARY_CACHE_MAX);

    await summarize(files[ACTIVITY_SUMMARY_CACHE_MAX]!); // miss: evicts f1, the least recently used
    expect(claudeParse).toHaveBeenCalledTimes(ACTIVITY_SUMMARY_CACHE_MAX + 1);

    await summarize(files[0]!);
    expect(claudeParse).toHaveBeenCalledTimes(ACTIVITY_SUMMARY_CACHE_MAX + 1);

    await summarize(files[1]!);
    expect(claudeParse).toHaveBeenCalledTimes(ACTIVITY_SUMMARY_CACHE_MAX + 2);
  });

  it('re-applies the tool and working recency guards on a cache hit', async () => {
    const [file] = await transcripts(1);
    const { mtimeMs } = await stat(file!);
    claudeParse.mockImplementation(async () => result({
      mtimeMs,
      messages: [{ id: 'a1', role: 'assistant', text: '', createdAt: new Date(mtimeMs).toISOString(), sequence: 1 }],
      pendingToolUse: new Map([['t1', { toolTitle: 'Bash', sequence: 2 }]]),
    } as unknown as Partial<ParseResult>));
    vi.useFakeTimers({ toFake: ['Date'] });

    vi.setSystemTime(mtimeMs + 1_000);
    expect(await summarize(file!)).toMatchObject({ isWorking: true, currentTool: 'Bash', turnEnded: false });

    vi.setSystemTime(mtimeMs + 35_000);
    expect(await summarize(file!)).toMatchObject({ isWorking: true, currentTool: null, turnEnded: false });
    expect(claudeParse).toHaveBeenCalledTimes(1);

    vi.setSystemTime(mtimeMs + 190_000);
    expect(await summarize(file!)).toMatchObject({ isWorking: false, currentTool: null, turnEnded: false });
    expect(claudeParse).toHaveBeenCalledTimes(1);
  });

  it('holds at most ACTIVITY_SUMMARY_CACHE_MAX entries and returns no messages', async () => {
    const files = await transcripts(600);
    for (const file of files) {
      const summary = await summarize(file);
      expect('messages' in summary).toBe(false);
    }
    expect(ACTIVITY_SUMMARY_CACHE_MAX).toBe(512);
    expect(_activitySummaryCacheSizeForTests()).toBe(512);
    expect('messages' in await summarize(files[599]!)).toBe(false); // a hit returns no messages either
  });
});
