/** PAN-7155: a Claude transcript is read from its end, then only where it grew. Checks byte ranges, not time. */
import type * as FsPromises from 'node:fs/promises';
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeTimelineCursor, timelineKeyOfMessage, timelineKeyOfWork } from '@overdeck/contracts';

const reads = vi.hoisted(() => [] as Array<{ position: number; bytes: number }>);
/** Runs once, after `reads` more reads, to change the file in the middle of an operation. */
const afterRead = vi.hoisted(() => ({ reads: 0, run: async (): Promise<void> => undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      Object.assign(handle, {
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          const result = await read(buffer, offset, length, position);
          reads.push({ position, bytes: result.bytesRead });
          if (afterRead.reads > 0 && --afterRead.reads === 0) await afterRead.run();
          return result;
        },
      });
      return handle;
    },
  };
});

const { findClaudeToolEntryFrom, readCachedClaudeTranscript, readClaudeTranscript, withOpenToolCalls } = await import('../claude-transcript-reader.js');
const { resolveToolBodyEntry, selectHistoryPageBefore } = await import('../codex-transcript-ranges.js');
const { parseEntireConversation } = await import('../parser.js');
const { selectInitialWindow, selectNewest } = await import('../window.js');
const { estimateParseResultChars } = await import('../tool-result-bounds.js');
const { resolveConversationMessageLocator } = await import('../../conversation-message-resolver.js');

const KIB = 1024;
let dir: string;
let file: string;
const bytesRead = (): number => reads.reduce((total, read) => total + read.bytes, 0);
const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
const at = (i: number): string => new Date(Date.UTC(2026, 11, 23) + i * 1000).toISOString();

/** One turn: a prompt, a reply with usage, a tool call and its result. About 2.5 KiB. */
function turn(i: number): string {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  return line({ type: 'user', uuid: `u${i}`, timestamp: at(i * 4), message: { role: 'user', content: `prompt ${i} é` } })
    + line({ type: 'assistant', uuid: `a${i}`, requestId: `r${i}`, timestamp: at(i * 4 + 1), message: { id: `m${i}`, role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use', usage, content: [{ type: 'text', text: `reply ${i} ${'x'.repeat(KIB)}` }] } })
    + line({ type: 'assistant', uuid: `b${i}`, requestId: `r${i}`, timestamp: at(i * 4 + 2), message: { id: `m${i}`, role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'ls' } }] } })
    + result(i);
}
const result = (i: number): string =>
  line({ type: 'user', uuid: `c${i}`, timestamp: at(i * 4 + 3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `result ${i} ${'y'.repeat(KIB)}` }] } });
const turns = (from: number, to: number): string => Array.from({ length: to - from }, (_, k) => turn(from + k)).join('');

const TAIL = { tailReadBytes: 32 * KIB };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-7155-reader-'));
  file = join(dir, 'session.jsonl');
  reads.length = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('readClaudeTranscript', () => {
  it('reads the end of a large file, then nothing, then only the appended bytes', async () => {
    await writeFile(file, turns(0, 200));
    const { size } = await stat(file);

    const first = await readClaudeTranscript(file, undefined, TAIL);
    expect(first.result.messages.at(-1)?.id).toBe('a199');
    expect(first.result.historyStartOffset).toBeGreaterThanOrEqual(size - TAIL.tailReadBytes);
    expect(bytesRead()).toBeLessThan(TAIL.tailReadBytes + 80 * KIB);
    expect(bytesRead()).toBeLessThan(size / 4);

    reads.length = 0;
    expect(await readClaudeTranscript(file, first, TAIL)).toBe(first);
    expect(reads).toEqual([]);

    const appended = turn(200);
    await appendFile(file, appended);
    const second = await readClaudeTranscript(file, first, TAIL);
    expect(second.result.messages.slice(-2).map((m) => m.id)).toEqual(['u200', 'a200']);
    // The appended bytes once, plus at most two 4 KiB fingerprints read twice.
    expect(reads.filter((read) => read.position === size)).toEqual([{ position: size, bytes: Buffer.byteLength(appended) }]);
    expect(bytesRead()).toBeLessThanOrEqual(Buffer.byteLength(appended) + 4 * 4 * KIB);
  });

  it('gives the same rows and totals as a full parse, however the file was read', async () => {
    await writeFile(file, turns(0, 5));
    let read = await readClaudeTranscript(file);
    for (let i = 5; i < 12; i++) {
      await appendFile(file, turn(i));
      read = await readClaudeTranscript(file, read);
    }
    const full = await parseEntireConversation(file, { flushPendingToolUse: false });
    expect(read.result.messages).toEqual(full.messages);
    expect(read.result.workLog).toEqual(full.workLog);
    expect(read.result.totalTokens).toBe(12 * 15);
    expect(read.result.totalCost).toBeCloseTo(full.totalCost, 10);
    expect(read.result.historyStartOffset).toBeUndefined();
  });

  it('numbers rows alike in a tail read and a full read, and marks partial totals', async () => {
    await writeFile(file, turns(0, 60));
    const tail = (await readClaudeTranscript(file, undefined, TAIL)).result;
    const full = await parseEntireConversation(file, { flushPendingToolUse: false });
    const numbers = new Map(full.messages.map((m) => [m.id, m.sequence]));
    expect(tail.messages.length).toBeGreaterThan(3);
    for (const message of tail.messages) expect(message.sequence).toBe(numbers.get(message.id));
    expect(tail.parsedFromOffset).toBe(tail.historyStartOffset);
    expect(full.parsedFromOffset).toBeUndefined();
  });

  it.each([
    ['replaced by a longer file', async () => { await writeFile(`${file}.new`, turns(50, 60)); await rename(`${file}.new`, file); }],
    ['rewritten in place with other content', async () => writeFile(file, turns(50, 60))],
    ['truncated', async () => writeFile(file, turns(50, 51))],
  ])('starts over when the transcript is %s', async (_name, change) => {
    await writeFile(file, turns(0, 5));
    const first = await readClaudeTranscript(file);
    await change();
    const second = await readClaudeTranscript(file, first);
    expect(second.result.messages).toEqual((await parseEntireConversation(file)).messages);
  });

  it('completes a tool call whose result arrives in a later read, without changing the earlier result', async () => {
    await writeFile(file, turns(0, 1).replace(result(0), ''));
    const first = await readClaudeTranscript(file);
    expect(withOpenToolCalls(first.result).workLog.map((w) => [w.id, w.result])).toEqual([['t0', undefined]]);

    await appendFile(file, result(0));
    const second = await readClaudeTranscript(file, first);
    expect(withOpenToolCalls(second.result).workLog).toMatchObject([{ id: 't0', result: expect.stringContaining('result 0') }]);
    expect(first.result.pendingToolUse.has('t0')).toBe(true);
  });

  it('keeps a bounded window of the newest rows as the file grows, with complete totals', async () => {
    const limits = { maxRetainedChars: 24 * KIB, windowTargetChars: 16 * KIB };
    await writeFile(file, turns(0, 5));
    let read = await readClaudeTranscript(file, undefined, limits);
    for (let i = 5; i < 40; i++) {
      await appendFile(file, turn(i));
      read = await readClaudeTranscript(file, read, limits);
      // The size carried from read to read is the size of the rows held, also after the window moved.
      expect(read.retainedChars).toBe(estimateParseResultChars(read.result));
    }
    expect(read.result.messages.at(-1)?.id).toBe('a39');
    expect(read.result.messages.length).toBeLessThan(25);
    expect(read.result.historyStartOffset).toBeGreaterThan(0);
    expect(read.result.parsedFromOffset).toBeUndefined();
    expect(read.result.totalTokens).toBe(40 * 15);
  });

  it('starts over when the file is cut while appended bytes are read', async () => {
    await writeFile(file, turns(0, 5));
    const first = await readClaudeTranscript(file);
    await appendFile(file, turn(5));
    // The two reads that compare the parsed prefix succeed; the file is cut before the parse.
    Object.assign(afterRead, { reads: 2, run: () => writeFile(file, turns(0, 2)) });
    const second = await readClaudeTranscript(file, first);
    expect(second.result.messages.map((m) => m.id)).toEqual(['u0', 'a0', 'u1', 'a1']);

    await appendFile(file, turn(2));
    const third = await readClaudeTranscript(file, second);
    expect(third.result.messages.map((m) => m.id)).toEqual(['u0', 'a0', 'u1', 'a1', 'u2', 'a2']);
  });

  it('reads a missing transcript as empty, then the file once it exists', async () => {
    const missing = await readClaudeTranscript(file);
    expect(missing.result.messages).toEqual([]);
    await writeFile(file, turns(0, 1));
    expect((await readClaudeTranscript(file, missing)).result.messages).toHaveLength(2);
  });

  it('shares its position between readers of one process', async () => {
    await writeFile(file, turns(0, 5));
    const [first, second] = await Promise.all([readCachedClaudeTranscript(file), readCachedClaudeTranscript(file)]);
    expect(second).toBe(first);
    expect(reads.filter((read) => read.position === 0 && read.bytes > 4 * KIB)).toHaveLength(1);
  });
});

describe('older rows of a bounded Claude conversation', () => {
  it('pages back to the first row without a gap or a duplicate', async () => {
    await writeFile(file, turns(0, 80));
    const parsed = (await readClaudeTranscript(file, undefined, TAIL)).result;
    const options = { stepBytes: 8 * KIB, maxBytes: 64 * KIB };
    let page = selectInitialWindow(parsed, 'x', { maxRows: 6, maxBytes: 1024 * KIB });
    expect(page.window).toMatchObject({ hasOlder: true, bounded: true });

    const seen = new Set([...page.messages.map((m) => m.id), ...page.workLog.map((w) => w.id)]);
    for (let i = 0; page.window.hasOlder && i < 200; i++) {
      const oldest = [...page.messages.map(timelineKeyOfMessage), ...page.workLog.map(timelineKeyOfWork)]
        .sort((a, b) => a[1] - b[1])[0]!;
      page = await selectHistoryPageBefore(parsed, file, oldest, 10, 'x', options);
      for (const row of [...page.messages, ...page.workLog]) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
    }
    expect(seen.size).toBe(80 * 3);
  });

  it('loses no row of a transcript whose records are not in time order', async () => {
    const fixture = new URL('../../__fixtures__/misordered-session.jsonl', import.meta.url).pathname;
    const { size } = await stat(fixture);
    const full = await parseEntireConversation(fixture);
    const parsed = (await readClaudeTranscript(fixture, undefined, { tailReadBytes: Math.floor(size / 3) })).result;
    expect(parsed.historyStartOffset).toBeGreaterThan(0);

    let page = selectInitialWindow(parsed, 'x');
    const seen = new Set([...page.messages, ...page.workLog].map((row) => row.id));
    for (let i = 0; page.window.hasOlder && i < 50; i++) {
      const cursor = decodeTimelineCursor(page.window.cursor!)!;
      page = await selectHistoryPageBefore(parsed, fixture, cursor, 2, 'x', { stepBytes: 512, maxBytes: 4 * KIB });
      for (const row of [...page.messages, ...page.workLog]) seen.add(row.id);
    }
    expect([...seen].sort()).toEqual([...full.messages, ...full.workLog].map((row) => row.id).sort());
  });

  describe('with a tool call older than the rows in memory', () => {
    const LIMITS = { maxRetainedChars: 48 * KIB, windowTargetChars: 32 * KIB };
    const TURNS = 80;

    /** Reads the transcript turn by turn, as a live view does, so the window slides past turn 3. */
    async function readLive(lateResult: boolean) {
      await writeFile(file, turns(0, 3) + turn(3).replace(result(3), ''));
      let read = await readClaudeTranscript(file, undefined, LIMITS);
      for (let i = 4; i < TURNS; i++) {
        await appendFile(file, turn(i));
        read = await readClaudeTranscript(file, read, LIMITS);
      }
      if (lateResult) {
        await appendFile(file, result(3));
        read = await readClaudeTranscript(file, read, LIMITS);
      }
      const parsed = withOpenToolCalls(read.result);
      const old = parsed.workLog.find((row) => row.id === 't3')!;
      expect(old.sequence).toBeLessThan(parsed.historyStartOffset!);
      return parsed;
    }

    /** Every row a viewer sees by following `window.cursor` to the start, as the timeline does. */
    async function rowsSeen(parsed: Awaited<ReturnType<typeof readLive>>, first: ReturnType<typeof selectInitialWindow>) {
      let page = first;
      const seen = new Set([...page.messages, ...page.workLog].map((row) => row.id));
      for (let i = 0; page.window.hasOlder && i < 200; i++) {
        page = await selectHistoryPageBefore(parsed, file, decodeTimelineCursor(page.window.cursor!)!, 10, 'x', { stepBytes: 8 * KIB, maxBytes: 64 * KIB });
        for (const row of [...page.messages, ...page.workLog]) seen.add(row.id);
      }
      return seen;
    }

    it.each([['never finished', false], ['finished after the window moved on', true]])('reaches every row when it %s', async (_name, lateResult) => {
      const parsed = await readLive(lateResult);
      // A window that holds only some of the rows in memory, one that holds all of them, and `?limit=N`.
      const small = selectInitialWindow(parsed, 'x', { maxRows: 6, maxBytes: 1024 * KIB });
      expect((await rowsSeen(parsed, small)).size).toBe(TURNS * 3);
      expect((await rowsSeen(parsed, selectInitialWindow(parsed, 'x'))).size).toBe(TURNS * 3);
      expect((await rowsSeen(parsed, selectNewest(parsed, 200, 'x'))).size).toBe(TURNS * 3);
    });

    it('still shows an open call in the first window', async () => {
      const window = selectInitialWindow(await readLive(false), 'x', { maxRows: 6, maxBytes: 1024 * KIB });
      expect(window.workLog[0]).toMatchObject({ id: 't3' });
    });
  });

  it('keeps the rows of one record on one page', async () => {
    const calls = (i: number) => line({ type: 'assistant', uuid: `a${i}`, timestamp: at(i), message: { id: `m${i}`, role: 'assistant', content: [
      { type: 'text', text: `reply ${i} ${'x'.repeat(KIB)}` },
      ...[1, 2, 3].map((n) => ({ type: 'thinking', thinking: `thought ${i}.${n}` })),
    ] } });
    await writeFile(file, Array.from({ length: 80 }, (_, i) => calls(i)).join(''));
    const parsed = (await readClaudeTranscript(file, undefined, TAIL)).result;
    let page = selectInitialWindow(parsed, 'x');
    const seen = new Set([...page.messages, ...page.workLog].map((row) => row.id));
    for (let i = 0; page.window.hasOlder && i < 200; i++) {
      page = await selectHistoryPageBefore(parsed, file, decodeTimelineCursor(page.window.cursor!)!, 1, 'x', { stepBytes: 4 * KIB, maxBytes: 64 * KIB });
      for (const row of [...page.messages, ...page.workLog]) seen.add(row.id);
    }
    expect(seen.size).toBe(80 * 4);
  });

  it('reads a tool body that is only on disk from its call onward', async () => {
    await writeFile(file, turns(0, 80));
    const parsed = (await readClaudeTranscript(file, undefined, TAIL)).result;
    const full = await parseEntireConversation(file);
    const seq = full.workLog.find((w) => w.id === 't7')!.sequence!;

    expect((await resolveToolBodyEntry(file, parsed, 't7', seq))?.result).toContain('result 7');
    expect(await findClaudeToolEntryFrom(file, seq + 1, 't7')).toBeUndefined();
    expect(await findClaudeToolEntryFrom(file, seq, 'other')).toBeUndefined();
  });

  it('finds the message of a search hit by reading around it', async () => {
    await writeFile(file, turns(0, 200));
    const { size } = await stat(file);
    const target = (await parseEntireConversation(file)).messages.find((m) => m.id === 'a20')!;
    reads.length = 0;

    expect(await resolveConversationMessageLocator(file, target.sequence! + 30)).toEqual({ messageId: 'a20', sequence: target.sequence, byteOffset: target.sequence! + 30 });
    expect(bytesRead()).toBeLessThan(size / 3);
  });
});

describe('advisor calls and cache-write durations (PAN-7459)', () => {
  const fixture = join(import.meta.dirname, '../../../../../lib/costs/__tests__/fixtures/claude/advisor-session.jsonl');

  it('counts advisor calls and 1-hour cache writes in the cost and tokens, not in the context usage', async () => {
    const { result } = await readClaudeTranscript(fixture);
    expect(result.totalCost).toBeCloseTo(2.8061, 4);
    // 1,121,688 tokens of the 7 requests and 154,418 of the advisor call.
    expect(result.totalTokens).toBe(1_121_688 + 148_425 + 5_993);
    expect(result.latestAssistantUsage).toEqual({
      lastInputTokens: 2,
      lastCacheReadTokens: 149_264,
      lastCacheCreationTokens: 916,
      maxObservedInputTokens: 4 + 292_912 + 3_543,
      lastModel: 'claude-opus-5-6',
      lastTimestamp: '2026-12-23T08:55:50.344Z',
    });
  });
});
