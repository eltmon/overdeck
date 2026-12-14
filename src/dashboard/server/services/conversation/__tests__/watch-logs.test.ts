/** PAN-6558 FR-6: the Claude watcher logs when fs.watch gives up and when the reconcile finds a missed append. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParseResult } from '../types.js';

const mocks = vi.hoisted(() => ({ watch: vi.fn(), stat: vi.fn(), parse: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  watch: mocks.watch,
  stat: mocks.stat,
}));
vi.mock('../parser.js', () => ({ parseConversationMessages: mocks.parse }));

import { watchConversation } from '../watch.js';

const FILE = '/tmp/session.jsonl';
let size = 0;
const parsedTo = (byteOffset: number) => ({
  messages: [], workLog: [], byteOffset, pendingToolUse: new Map(), unresolvedResults: new Map(),
}) as unknown as ParseResult;
const neverYields = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<unknown>>(() => {}) }) });
let warn: ReturnType<typeof vi.spyOn>;
const watchLines = (prefix: string) => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith(prefix));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  size = 0;
  mocks.stat.mockImplementation(async () => ({ size }));
  mocks.parse.mockImplementation(async () => parsedTo(size));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('watchConversation log lines (PAN-6558)', () => {
  it('logs one fs.watch failed line with the error code, then polls', async () => {
    mocks.watch.mockImplementation(() => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new Error('x'), { code: 'EMFILE' })) }),
    }));
    const handle = watchConversation(FILE, () => {});
    await vi.advanceTimersByTimeAsync(0);

    expect(watchLines('[conv-watch] fs.watch')).toEqual([
      `[conv-watch] fs.watch failed (EMFILE) for ${FILE}; polling every 500 ms`,
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.parse).toHaveBeenCalled();
    handle.stop();
  });

  it('logs the reconcile miss once while the file keeps growing', async () => {
    mocks.watch.mockImplementation(neverYields);
    const callback = vi.fn();
    const handle = watchConversation(FILE, callback);

    size = 100;
    await vi.advanceTimersByTimeAsync(5_000);
    size = 250;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(mocks.parse).toHaveBeenCalledTimes(2);
    expect(watchLines('[conv-watch] reconcile found')).toEqual([
      `[conv-watch] reconcile found 100 unread bytes in ${FILE}; fs.watch missed them`,
    ]);
    handle.stop();
  });

  it('logs nothing when stop() aborts the watcher', async () => {
    mocks.watch.mockImplementation((_file: string, { signal }: { signal: AbortSignal }) => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<unknown>>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' })));
        }),
      }),
    }));
    const handle = watchConversation(FILE, () => {});
    await vi.advanceTimersByTimeAsync(0);
    handle.stop();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(watchLines('[conv-watch] fs.watch')).toEqual([]);
  });
});
