import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Stream } from 'effect';
import type { ConversationEvent } from '@overdeck/contracts';
import type { ParseResult } from '../conversation/types.js';

const mocks = vi.hoisted(() => ({
  watch: vi.fn(), close: vi.fn(), on: vi.fn(), stat: vi.fn(), stopPoller: vi.fn(), refresh: vi.fn(), startPoller: vi.fn(),
}));
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), watch: mocks.watch }));
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(), stat: mocks.stat }));
vi.mock('../conversation/subagents.js', () => ({ startSubagentListPolling: mocks.startPoller }));
vi.mock('../conversation/codex-subagents.js', () => ({ listCodexSubagents: vi.fn() }));
import { FULL_PARSE_RECONCILE_MS, FULL_PARSE_RERESOLVE_MS, streamResolvedFullParseSnapshots } from '../full-parse-stream.js';

const parsed = (text = 'Hello'): ParseResult => ({
  messages: [{ id: 'user', role: 'user', text, createdAt: '2026-09-09' }], workLog: [],
  streaming: false, totalCost: 0, totalTokens: 0, byteOffset: 100, mtimeMs: 1,
  latestAssistantUsage: null, contextBoundaryOffset: 0, contextActiveBytes: 100,
  pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: 1,
});
let change: (event: string, filename: string) => void;
let watcherError: ((error: Error) => void) | undefined;
let controller: AbortController;
let running: Promise<unknown>;
let events: ConversationEvent[];
// Effect schedules queued offers on the next tick after promises resolve.
const flush = () => vi.advanceTimersByTimeAsync(1);
const start = (
  parse: (path: string) => Promise<ParseResult>,
  resolve = async () => '/tmp/rollout.jsonl',
  subagents = false,
  resume?: Parameters<typeof streamResolvedFullParseSnapshots>[5],
) => {
  controller = new AbortController();
  events = [];
  running = Effect.runPromise(streamResolvedFullParseSnapshots(resolve, parse, null, false, subagents, resume).pipe(
    Stream.runForEach(event => Effect.sync(() => { events.push(event); })),
  ), { signal: controller.signal }).catch(() => {});
};
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  watcherError = undefined;
  mocks.on.mockImplementation((event: string, handler: (error: Error) => void) => { if (event === 'error') watcherError = handler; });
  mocks.watch.mockImplementation((_path, cb) => { change = cb; return { close: mocks.close, on: mocks.on }; });
  mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 100, mtimeMs: 1 });
  mocks.startPoller.mockResolvedValue({ stop: mocks.stopPoller, refresh: mocks.refresh });
});
afterEach(async () => { controller?.abort(); await flush(); await running; vi.useRealTimers(); });

describe('full parser stream lifecycle', () => {
  it('coalesces file events, suppresses unchanged history, and cleans the watcher and subagent poller', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse, undefined, true);
    await flush();
    expect(events).toHaveLength(1);
    expect(mocks.watch).toHaveBeenCalledWith('/tmp', expect.any(Function));
    change('change', 'unrelated.jsonl');
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledTimes(1);
    change('change', 'rollout.jsonl'); change('change', 'rollout.jsonl');
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(1);
    change('change', 'rollout.jsonl');
    controller.abort(); await flush(); await running;
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.stopPoller).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('watches replacement files and emits a reset that can clear shorter cached history', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();
    mocks.stat.mockResolvedValue({ dev: 1, ino: 3, size: 0, mtimeMs: 2 });
    parse.mockResolvedValue({ ...parsed(), messages: [] });
    change('rename', 'rollout.jsonl'); await vi.advanceTimersByTimeAsync(300); await flush();
    expect(events[1]).toMatchObject({ snapshot: true, reset: true, messages: [] });
    mocks.stat.mockResolvedValue({ dev: 1, ino: 3, size: 100, mtimeMs: 3 });
    parse.mockResolvedValue(parsed('New'));
    change('change', 'rollout.jsonl'); await vi.advanceTimersByTimeAsync(300); await flush();
    expect(events[2]).toMatchObject({ snapshot: false, messages: [{ text: 'New' }] });
  });

  it('retries an append that arrives during parsing before emitting the next delta', async () => {
    let finish!: (result: ParseResult) => void;
    const parse = vi.fn<() => Promise<ParseResult>>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(parsed('Updated'));
    start(parse); await flush();
    change('change', 'rollout.jsonl'); await vi.advanceTimersByTimeAsync(300);
    finish(parsed()); await flush();
    expect(parse).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ snapshot: false, messages: [{ text: 'Updated' }] });
  });
  it('closes the watcher immediately when disconnected during the initial parse', async () => {
    let finish!: (result: ParseResult) => void;
    start(() => new Promise(resolve => { finish = resolve; }));
    await flush();
    controller.abort(); await flush(); await running;
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    finish(parsed()); await flush();
    expect(events).toEqual([]);
  });

  it('treats work-log-only parses as content and stops transcript discovery', async () => {
    const resolve = vi.fn(async () => '/tmp/rollout.jsonl');
    const result = {
      ...parsed(),
      messages: [],
      workLog: [{ id: 'tool-1', label: 'Read', tone: 'tool' as const, createdAt: '2026-09-09' }],
    };
    start(async () => result, resolve);
    await flush();
    await vi.advanceTimersByTimeAsync(3000);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('stamps the window with the transcript id and resumes from it (PAN-4558)', async () => {
    const sequenced = (): ParseResult => ({ ...parsed(), messages: [
      { id: 'a', role: 'user', text: 'old', createdAt: '2026-09-09', sequence: 1 },
      { id: 'b', role: 'assistant', text: 'new', createdAt: '2026-09-10', sequence: 2 },
    ] });
    start(async () => sequenced());
    await flush();
    expect(events[0]).toMatchObject({ snapshot: true, window: { transcript: '1:2', hasOlder: false } });
    controller.abort(); await flush(); await running;

    start(async () => sequenced(), undefined, false, { afterSequence: 1, openIds: [], transcript: '1:2' });
    await flush();
    expect(events[0]).toMatchObject({ snapshot: false, metadataSnapshot: true, messages: [{ id: 'b' }], workLog: [] });
  });
});

describe('full parser stream reconcile (PAN-6558)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('uses a 5 s reconcile and a 30 s re-resolve', () => {
    expect(FULL_PARSE_RECONCILE_MS).toBe(5_000);
    expect(FULL_PARSE_RERESOLVE_MS).toBe(30_000);
  });

  it('re-reads a grown transcript within 5 s when the watcher never fires (PAN-6558)', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();
    expect(parse).toHaveBeenCalledTimes(1);

    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 200, mtimeMs: 2 });
    parse.mockResolvedValue({ ...parsed(), messages: [...parsed().messages, { id: 'reply', role: 'assistant', text: 'Grown', createdAt: '2026-09-10' }] });
    await vi.advanceTimersByTimeAsync(5_000); await flush();

    expect(parse).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({ snapshot: false, messages: [{ id: 'reply', text: 'Grown' }] });
  });

  it('retries a failed parse on the next reconcile tick', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();

    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 200, mtimeMs: 2 });
    parse.mockRejectedValueOnce(new Error('read during a write'));
    change('change', 'rollout.jsonl'); await vi.advanceTimersByTimeAsync(300); await flush();
    expect(parse).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(1);

    parse.mockResolvedValue(parsed('Retried'));
    await vi.advanceTimersByTimeAsync(5_000); await flush();
    expect(parse).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toMatchObject({ snapshot: false, messages: [{ text: 'Retried' }] });
  });

  it('does not parse on a tick when the stat signature is unchanged', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();
    await vi.advanceTimersByTimeAsync(15_000); await flush();
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('switches to a re-resolved transcript after 30 s', async () => {
    const resolve = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('/tmp/a/rollout.jsonl')
      .mockResolvedValue('/tmp/b/rollout.jsonl');
    const parse = vi.fn(async (_file: string) => parsed());
    start(parse, resolve); await flush();
    expect(mocks.watch).toHaveBeenCalledWith('/tmp/a', expect.any(Function));

    mocks.stat.mockResolvedValue({ dev: 1, ino: 9, size: 50, mtimeMs: 5 });
    parse.mockResolvedValue(parsed('From b'));
    await vi.advanceTimersByTimeAsync(30_000); await flush();

    expect(mocks.watch).toHaveBeenLastCalledWith('/tmp/b', expect.any(Function));
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenLastCalledWith('/tmp/b/rollout.jsonl');
    expect(events.at(-1)).toMatchObject({ snapshot: true, reset: true, messages: [{ text: 'From b' }] });
  });

  it('keeps updating after the directory watcher emits error', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();
    expect(watcherError).toBeTypeOf('function');
    watcherError?.(new Error('EMFILE'));
    expect(mocks.close).toHaveBeenCalledTimes(1);

    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 200, mtimeMs: 2 });
    parse.mockResolvedValue(parsed('After error'));
    await vi.advanceTimersByTimeAsync(5_000); await flush();
    expect(events.at(-1)).toMatchObject({ snapshot: false, messages: [{ text: 'After error' }] });
  });
});

describe('full parser stream log lines (PAN-6558)', () => {
  let log: ReturnType<typeof vi.spyOn>;
  const lines = (prefix: string) => log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith(prefix));
  beforeEach(() => { log = vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('logs one open line and one close line that counts the delta', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();
    expect(lines('[conv-stream] full-parse open file=')).toEqual([
      expect.stringMatching(/^\[conv-stream\] full-parse open file=\/tmp\/rollout\.jsonl first=snapshot messages=1 workLog=0 initialParseMs=\d+$/),
    ]);

    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 200, mtimeMs: 2 });
    parse.mockResolvedValue(parsed('Next'));
    change('change', 'rollout.jsonl'); await vi.advanceTimersByTimeAsync(300); await flush();
    expect(events).toHaveLength(2);

    controller.abort(); await flush(); await running;
    expect(lines('[conv-stream] full-parse open')).toHaveLength(1);
    expect(lines('[conv-stream] full-parse close')).toEqual([
      expect.stringMatching(/^\[conv-stream\] full-parse close file=\/tmp\/rollout\.jsonl deltas=1 reconciles=0 lifetimeMs=\d+$/),
    ]);
  });

  it('logs the reconcile re-read once across two reconcile-triggered emits', async () => {
    const parse = vi.fn(async () => parsed());
    start(parse); await flush();

    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 200, mtimeMs: 2 });
    await vi.advanceTimersByTimeAsync(5_000); await flush();
    mocks.stat.mockResolvedValue({ dev: 1, ino: 2, size: 300, mtimeMs: 3 });
    await vi.advanceTimersByTimeAsync(5_000); await flush();

    expect(parse).toHaveBeenCalledTimes(3);
    expect(lines('[conv-stream] full-parse reconcile re-read')).toEqual([
      '[conv-stream] full-parse reconcile re-read /tmp/rollout.jsonl: the watcher reported no change',
    ]);
    controller.abort(); await flush(); await running;
    expect(lines('[conv-stream] full-parse close')).toEqual([expect.stringContaining('reconciles=2')]);
  });
});
