import { describe, expect, it, vi, beforeEach } from 'vitest';
const mocks = vi.hoisted(() => ({ stat: vi.fn(), job: vi.fn() }));
vi.mock('node:fs/promises', () => ({ stat: mocks.stat }));
vi.mock('../dashboard-db-task.js', () => ({ runDashboardDbJob: mocks.job }));
import { OVERSIZED_SNAPSHOTS_MAX_RETAINED_CHARS, sharedTranscriptParser, parseStateFromSnapshot } from '../shared-transcript-parser.js';
import type { ParseResult } from '../conversation/types.js';
import type { WorkLogEntry } from '@overdeck/contracts';

describe('shared transcript parser', () => {
  beforeEach(() => {
    mocks.stat.mockReset();
    mocks.job.mockReset();
  });

  it('shares one worker parse among subscribers, refreshes changed files, and retries failures', async () => {
    mocks.stat.mockResolvedValue({ dev: 1, ino: 1, size: 100, mtimeMs: 1 });
    const result = { messages: [], workLog: [] };
    mocks.job.mockResolvedValue(result);
    const first = sharedTranscriptParser('codex');
    const second = sharedTranscriptParser('codex');
    expect(await Promise.all([first('/shared.jsonl'), second('/shared.jsonl')])).toEqual([result, result]);
    expect(mocks.job).toHaveBeenCalledTimes(1);
    mocks.stat.mockResolvedValue({ dev: 1, ino: 1, size: 200, mtimeMs: 2 });
    mocks.job.mockRejectedValueOnce(new Error('transient read failure'));
    await expect(first('/shared.jsonl')).rejects.toThrow('transient read failure');
    expect(await second('/shared.jsonl')).toBe(result);
    expect(mocks.job).toHaveBeenCalledTimes(3);
  });

  it('dispatches exactly one parseTranscriptSnapshot job with parser claude-initial for an unchanged stat signature', async () => {
    mocks.stat.mockResolvedValue({ dev: 2, ino: 2, size: 50, mtimeMs: 5 });
    const result = { messages: [], workLog: [] };
    mocks.job.mockResolvedValue(result);
    const parse = sharedTranscriptParser('claude-initial');

    await parse('/claude-a.jsonl');
    await parse('/claude-a.jsonl');

    expect(mocks.job).toHaveBeenCalledTimes(1);
    expect(mocks.job).toHaveBeenCalledWith('parseTranscriptSnapshot', {
      sessionFile: '/claude-a.jsonl',
      parser: 'claude-initial',
      signature: '2:2:50:5',
    });
  });

  it('does not hand a request made after an append the result of a parse started before it (PAN-6558)', async () => {
    // Coalesce the way runDashboardDbJob does: one in-flight promise per stringified payload.
    const inFlight = new Map<string, Promise<unknown>>();
    const resolvers = new Map<string, (value: unknown) => void>();
    mocks.job.mockImplementation((_operation: string, payload: unknown) => {
      const key = JSON.stringify(payload);
      const existing = inFlight.get(key);
      if (existing) return existing;
      const promise = new Promise((resolve) => resolvers.set(key, resolve))
        .finally(() => inFlight.delete(key));
      inFlight.set(key, promise);
      return promise;
    });
    const resultA = { messages: [], workLog: [], lastSequence: 1 };
    const resultB = { messages: [], workLog: [], lastSequence: 2 };
    const parse = sharedTranscriptParser('codex');

    mocks.stat.mockResolvedValue({ dev: 12, ino: 12, size: 100, mtimeMs: 1 });
    const a = parse('/appended.jsonl');
    await vi.waitFor(() => expect(mocks.job).toHaveBeenCalledTimes(1));
    mocks.stat.mockResolvedValue({ dev: 12, ino: 12, size: 200, mtimeMs: 2 });
    const b = parse('/appended.jsonl');
    await vi.waitFor(() => expect(mocks.job).toHaveBeenCalledTimes(2));

    const [keyA, keyB] = [...resolvers.keys()];
    resolvers.get(keyA)?.(resultA);
    if (keyB) resolvers.get(keyB)?.(resultB);

    expect(await a).toBe(resultA);
    expect(await b).toBe(resultB);
    expect(mocks.job).toHaveBeenCalledTimes(2);
    expect(await parse('/appended.jsonl')).toBe(resultB);
    expect(mocks.job).toHaveBeenCalledTimes(2);
  });

  it('shares one job between two concurrent claude-initial calls for the same file', async () => {
    mocks.stat.mockResolvedValue({ dev: 3, ino: 3, size: 10, mtimeMs: 1 });
    const result = { messages: [], workLog: [] };
    mocks.job.mockResolvedValue(result);
    const parse = sharedTranscriptParser('claude-initial');

    const [a, b] = await Promise.all([parse('/claude-b.jsonl'), parse('/claude-b.jsonl')]);

    expect(a).toBe(result);
    expect(b).toBe(result);
    expect(mocks.job).toHaveBeenCalledTimes(1);
  });

  it('dispatches uncached when the session file does not exist yet, so a later call dispatches again', async () => {
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    mocks.stat.mockRejectedValueOnce(enoent);
    const result = { messages: [], workLog: [] };
    mocks.job.mockResolvedValueOnce(result);
    const parse = sharedTranscriptParser('claude-initial');

    expect(await parse('/claude-missing.jsonl')).toBe(result);
    expect(mocks.job).toHaveBeenCalledTimes(1);

    // Nothing was cached for a missing-file dispatch — the next call, now with
    // a successful (and unchanged) stat, dispatches its own job.
    mocks.stat.mockResolvedValue({ dev: 4, ino: 4, size: 0, mtimeMs: 1 });
    mocks.job.mockResolvedValueOnce(result);
    expect(await parse('/claude-missing.jsonl')).toBe(result);
    expect(mocks.job).toHaveBeenCalledTimes(2);
  });

  it('rethrows a non-ENOENT stat error', async () => {
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
    mocks.stat.mockRejectedValueOnce(eacces);
    const parse = sharedTranscriptParser('claude-initial');

    await expect(parse('/claude-denied.jsonl')).rejects.toThrow('denied');
  });

  describe('parseStateFromSnapshot', () => {
    function makeSnapshot(): ParseResult {
      return {
        messages: [],
        workLog: [],
        byteOffset: 0,
        streaming: false,
        totalCost: 0,
        totalTokens: 0,
        latestAssistantUsage: null,
        contextBoundaryOffset: 0,
        contextActiveBytes: 0,
        pendingToolUse: new Map([['tool-1', { id: 'tool-1' } as unknown as WorkLogEntry]]),
        unresolvedResults: new Map(),
        lastSequence: 1,
        mtimeMs: 0,
        planToolUseIds: new Set(['plan-1']),
        countedUsageIds: new Set(['usage-1']),
        orphanToolUseIds: new Set(['orphan-1']),
        fileEditsByAssistantId: new Map([['assistant-1', [{ tool: 'Edit', filePath: '/a.ts' }]]]),
      };
    }

    it('returns containers that are distinct objects: mutating one subscriber leaves the snapshot and another subscriber unchanged', () => {
      const snapshot = makeSnapshot();
      const subscriberA = parseStateFromSnapshot(snapshot);
      const subscriberB = parseStateFromSnapshot(snapshot);

      expect(subscriberA.pendingToolUse).not.toBe(snapshot.pendingToolUse);
      expect(subscriberA.pendingToolUse).not.toBe(subscriberB.pendingToolUse);
      expect(subscriberA.fileEditsByAssistantId).not.toBe(snapshot.fileEditsByAssistantId);

      subscriberA.pendingToolUse.delete('tool-1');

      expect(subscriberA.pendingToolUse.has('tool-1')).toBe(false);
      expect(snapshot.pendingToolUse.has('tool-1')).toBe(true);
      expect(subscriberB.pendingToolUse.has('tool-1')).toBe(true);
    });
  });
});

describe('shared transcript parser retained-character budget (PAN-5211)', () => {
  beforeEach(() => {
    mocks.stat.mockReset();
    mocks.job.mockReset();
  });

  const message = (text: string) => ({ id: 'm', role: 'user' as const, text, createdAt: '2026-11-13T00:00:00.000Z' });

  const MI = 1024 * 1024;

  it('reuses an over-cap result for a viewer who reconnects while the file is unchanged (PAN-7155)', async () => {
    mocks.stat.mockResolvedValue({ dev: 9, ino: 9, size: 100, mtimeMs: 1 });
    const huge = { messages: [message('h'.repeat(17 * MI))], workLog: [] };
    const grown = { messages: [message('g'.repeat(17 * MI))], workLog: [] };
    mocks.job.mockResolvedValueOnce(huge).mockResolvedValue(grown);
    const parse = sharedTranscriptParser('claude-initial');

    expect(await parse('/huge.jsonl')).toBe(huge);
    expect(await parse('/huge.jsonl')).toBe(huge);
    expect(await parse('/huge.jsonl')).toBe(huge);
    expect(mocks.job).toHaveBeenCalledTimes(1);

    // Size, mtime and inode are each part of the signature.
    for (const changed of [{ size: 101 }, { mtimeMs: 2 }, { ino: 10 }]) {
      mocks.job.mockClear();
      mocks.stat.mockResolvedValue({ dev: 9, ino: 9, size: 100, mtimeMs: 1, ...changed });
      expect(await parse('/huge.jsonl')).toBe(grown);
      expect(mocks.job).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps ordinary snapshots when an over-cap result arrives', async () => {
    mocks.stat.mockResolvedValue({ dev: 12, ino: 12, size: 100, mtimeMs: 1 });
    mocks.job.mockResolvedValueOnce({ messages: [message('small')], workLog: [] })
      .mockResolvedValueOnce({ messages: [message('h'.repeat(40 * MI))], workLog: [] });
    const parse = sharedTranscriptParser('claude-initial');

    await parse('/ordinary.jsonl');
    await parse('/over-cap.jsonl');
    await parse('/ordinary.jsonl');

    expect(mocks.job).toHaveBeenCalledTimes(2);
  });

  it('drops the oldest over-cap results past their own budget, and never keeps one larger than it', async () => {
    mocks.stat.mockResolvedValue({ dev: 13, ino: 13, size: 100, mtimeMs: 1 });
    mocks.job.mockImplementation(async (_operation: string, payload: { sessionFile: string }) => ({
      messages: [message('h'.repeat(payload.sessionFile === '/giant.jsonl' ? OVERSIZED_SNAPSHOTS_MAX_RETAINED_CHARS : 40 * MI))],
      workLog: [],
    }));
    const parse = sharedTranscriptParser('claude-initial');

    await parse('/first.jsonl');
    await parse('/second.jsonl');
    await parse('/giant.jsonl');
    mocks.job.mockClear();

    await parse('/second.jsonl');
    expect(mocks.job).toHaveBeenCalledTimes(0);
    await parse('/giant.jsonl');
    await parse('/first.jsonl');
    expect(mocks.job).toHaveBeenCalledTimes(2);
  });

  it('counts results waiting for their tool call toward the cap', async () => {
    mocks.stat.mockResolvedValue({ dev: 11, ino: 11, size: 100, mtimeMs: 1 });
    const waiting = {
      messages: [], workLog: [],
      unresolvedResults: new Map([['toolu_1', { isError: false, rawContent: [{ type: 'text', text: 'w'.repeat(OVERSIZED_SNAPSHOTS_MAX_RETAINED_CHARS) }] }]]),
    };
    mocks.job.mockResolvedValue(waiting);
    const parse = sharedTranscriptParser('claude-initial');

    await parse('/waiting.jsonl');
    await parse('/waiting.jsonl');

    expect(mocks.job).toHaveBeenCalledTimes(2);
  });

  it('reuses a result under the cap', async () => {
    mocks.stat.mockResolvedValue({ dev: 10, ino: 10, size: 100, mtimeMs: 1 });
    const small = { messages: [message('small')], workLog: [] };
    mocks.job.mockResolvedValue(small);
    const parse = sharedTranscriptParser('codex');

    expect(await parse('/small.jsonl')).toBe(small);
    expect(await parse('/small.jsonl')).toBe(small);
    expect(mocks.job).toHaveBeenCalledTimes(1);
  });
});

