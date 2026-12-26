/**
 * PAN-7155: opening or reconnecting to a large conversation reads the end of its transcript, then only
 * the bytes appended since. These tests use small files and check byte ranges, never time.
 */
import type * as FsPromises from 'node:fs/promises';
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => [] as Array<{ position: number; bytes: number }>);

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
          return result;
        },
      });
      return handle;
    },
  };
});

const { __resetCompactBoundaryCacheForTests, findLastCompactBoundary } = await import('../compact-boundary.js');
const {
  _resetSharedSubagentPollersForTests,
  BACKGROUND_SUBAGENT_IDLE_MS,
  createTaskNotificationScanner,
  startSubagentListPolling,
} = await import('../subagents.js');

const KIB = 1024;
const MIB = 1024 * KIB;
const NOW = Date.UTC(2026, 11, 23, 20, 0, 0);
const HOUR = 60 * 60_000;

let dir: string;
let file: string;

const bytesRead = (): number => reads.reduce((total, read) => total + read.bytes, 0);
const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
const filler = (at: number, chars = 4 * KIB): string =>
  line({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: 'x'.repeat(chars) } });
const notification = (id: string, at: number): string => line({
  type: 'queue-operation',
  operation: 'enqueue',
  timestamp: new Date(at).toISOString(),
  content: `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>`,
});
const boundary = (id: string): string => line({ type: 'system', subtype: 'compact_boundary', uuid: id });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOW });
  dir = await mkdtemp(join(tmpdir(), 'pan-7155-'));
  file = join(dir, 'session.jsonl');
  reads.length = 0;
});

afterEach(async () => {
  _resetSharedSubagentPollersForTests();
  __resetCompactBoundaryCacheForTests();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe('task notification scan', () => {
  const SCAN = 16 * KIB;
  // Far larger than the 256 KiB probe, so reading it whole cannot pass for a tail read.
  const oldHistory = (): string => filler(NOW - 5 * HOUR, 64 * KIB).repeat(48);

  it('reads only the end of the file first, then only appended bytes', async () => {
    await writeFile(file, notification('old', NOW - 5 * HOUR) + oldHistory() + notification('recent', NOW - 60_000));
    const { size } = await stat(file);
    const scan = createTaskNotificationScanner(file, undefined, SCAN);

    const first = await scan();
    expect(first.get('recent')).toBe(NOW - 60_000);
    expect(first.has('old')).toBe(false);
    expect(bytesRead()).toBeLessThan(size / 4);

    reads.length = 0;
    await scan();
    expect(bytesRead()).toBe(0);

    const appended = notification('next', NOW);
    await appendFile(file, appended);
    expect((await scan()).get('next')).toBe(NOW);
    expect(reads).toEqual([{ position: size, bytes: Buffer.byteLength(appended) }]);
  });

  it('steps back until every notification that can still matter is covered', async () => {
    const stoppedAt = NOW - BACKGROUND_SUBAGENT_IDLE_MS + 60_000;
    await writeFile(file, oldHistory() + notification('stopped', stoppedAt) + filler(NOW - 60_000).repeat(40));

    const notified = await createTaskNotificationScanner(file, undefined, SCAN)();

    expect(notified.get('stopped')).toBe(stoppedAt);
  });

  it('starts over when the transcript is replaced by a longer file', async () => {
    await writeFile(file, notification('first', NOW));
    const scan = createTaskNotificationScanner(file);
    await scan();

    await writeFile(`${file}.new`, notification('second', NOW) + filler(NOW));
    await rename(`${file}.new`, file);

    expect([...(await scan()).keys()]).toEqual(['second']);
  });

  it('shares one scan between overlapping calls', async () => {
    await writeFile(file, notification('a', NOW));
    const scan = createTaskNotificationScanner(file);

    await Promise.all([scan(), scan()]);

    expect(reads).toHaveLength(1);
  });

  it('reads nothing again when the last viewer leaves and one reconnects to an unchanged file', async () => {
    await writeFile(file, notification('a', NOW));
    const first = await startSubagentListPolling(file, () => new Set(), () => {});
    first.stop();
    expect(bytesRead()).toBeGreaterThan(0);

    reads.length = 0;
    const second = await startSubagentListPolling(file, () => new Set(), () => {});
    second.stop();

    expect(bytesRead()).toBe(0);
  });
});

describe('last compact boundary', () => {
  it('reads back from the end only as far as the last boundary', async () => {
    const before = boundary('one') + filler(NOW, 64 * KIB).repeat(48);
    await writeFile(file, before + boundary('two') + filler(NOW));
    const { size } = await stat(file);

    expect(await findLastCompactBoundary(file)).toBe(Buffer.byteLength(before));
    expect(bytesRead()).toBeLessThan(size / 2);

    reads.length = 0;
    expect(await findLastCompactBoundary(file)).toBe(Buffer.byteLength(before));
    expect(reads).toEqual([]);
  });

  it('finds a boundary at every position around a read block edge', async () => {
    const head = filler(NOW, 100);
    const record = boundary('edge');
    const marker = record.indexOf('"compact_boundary"');
    for (const shift of [0, 1, 9, 17, 18, 19]) {
      __resetCompactBoundaryCacheForTests();
      // Place the marker's byte `shift` exactly one 1 MiB block before the end of the file.
      const tail = `${'y'.repeat(MIB - (record.length - marker - shift) - 1)}\n`;
      await writeFile(file, head + record + tail);
      expect(await findLastCompactBoundary(file)).toBe(Buffer.byteLength(head));
    }
  });

  it('ignores the marker in other records and returns 0 without a boundary', async () => {
    await writeFile(file, filler(NOW) + line({ type: 'user', subtype: 'compact_boundary' }) + line({ type: 'system', nested: { subtype: 'compact_boundary' } }));

    expect(await findLastCompactBoundary(file)).toBe(0);
  });

  it('finds a boundary appended later, and searches a replaced file again', async () => {
    const before = filler(NOW);
    await writeFile(file, before);
    expect(await findLastCompactBoundary(file)).toBe(0);
    await appendFile(file, boundary('new') + filler(NOW));
    expect(await findLastCompactBoundary(file)).toBe(Buffer.byteLength(before));

    await writeFile(`${file}.new`, before + before + boundary('moved') + before.repeat(3));
    await rename(`${file}.new`, file);
    expect(await findLastCompactBoundary(file)).toBe(2 * Buffer.byteLength(before));
  });
});
