/**
 * PAN-4558: the Claude conversation stream opens with a windowed snapshot,
 * sends projected deltas, and on a matching resume sends only the rows the
 * client lacks.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatMessage, ConversationEvent, WorkLogEntry } from '@overdeck/contracts';
import { Effect, Stream } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ParseResult } from '../conversation-service.js';

const mocks = vi.hoisted(() => ({
  initialParse: vi.fn(),
  /** Results the fake watcher hands the stream right after it starts. */
  watchResults: [] as unknown[],
  /** PAN-6386: the mocked background-task poller, reconfigured per test. */
  backgroundPollerStart: vi.fn(async (_sessionFile: string, _emit: (event: ConversationEvent) => void) => ({
    refresh: vi.fn(async () => undefined),
    forceReplay: vi.fn(async () => undefined),
    stop: vi.fn(),
  })),
  /** PAN-6467: the mocked subagent-list poller start, reconfigured per test. */
  subagentPollerStart: vi.fn(async (
    _sessionFile: string,
    _pending: () => ReadonlySet<string>,
    _emit: (event: ConversationEvent) => void,
  ) => ({ refresh: vi.fn(async () => undefined), stop: vi.fn() })),
}));

vi.mock('../shared-transcript-parser.js', () => ({
  sharedTranscriptParser: () => mocks.initialParse,
  parseStateFromSnapshot: () => ({}),
}));
vi.mock('../conversation/subagents.js', () => ({
  startSubagentListPolling: mocks.subagentPollerStart,
}));
vi.mock('../conversation/background-tasks.js', () => ({
  startBackgroundTaskPolling: mocks.backgroundPollerStart,
}));
vi.mock('../conversation-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-service.js')>()),
  contextUsageFromParseResult: () => null,
  watchConversation: (_file: string, callback: (result: unknown) => Promise<void>) => {
    void (async () => {
      for (const result of mocks.watchResults) await callback(result);
    })();
    return { stop: vi.fn() };
  },
}));

const { streamClaudeTranscript, SLOW_SUBAGENT_LISTING_MS } = await import('../claude-transcript-stream.js');
const { transcriptIdOf } = await import('../conversation/window.js');

const TEST_DIR = mkdtempSync(join(tmpdir(), 'pan-4558-claude-stream-'));
const sessionFile = join(TEST_DIR, 'session.jsonl');
writeFileSync(sessionFile, '{}\n');
const { statSync } = await import('node:fs');
const TRANSCRIPT = transcriptIdOf(statSync(sessionFile));

function at(i: number): string {
  return new Date(Date.UTC(2026, 9, 19) + i * 1000).toISOString();
}

function parse(n: number, byteOffset = 1000, extraWork: WorkLogEntry[] = []): ParseResult {
  const messages: ChatMessage[] = [];
  const workLog: WorkLogEntry[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) messages.push({ id: `m${i}`, role: 'user', text: `message ${i}`, createdAt: at(i), sequence: i });
    else workLog.push({ id: `t${i}`, createdAt: at(i), label: 'Bash', tone: 'tool', result: 'ok', sequence: i });
  }
  return {
    messages,
    workLog: [...workLog, ...extraWork],
    byteOffset,
    streaming: false,
    totalCost: 0,
    totalTokens: 0,
    contextBoundaryOffset: 0,
    contextActiveBytes: 0,
    pendingToolUse: new Map(),
    unresolvedResults: new Map(),
    lastSequence: n,
    mtimeMs: 0,
  } as ParseResult;
}

type MessagesEvent = Extract<ConversationEvent, { kind: 'messages' }>;

async function firstEvents(n: number, resume?: Parameters<typeof streamClaudeTranscript>[4]): Promise<MessagesEvent[]> {
  const events = await Effect.runPromise(
    streamClaudeTranscript(sessionFile, 'conv', null, undefined, resume).pipe(Stream.take(n), Stream.runCollect),
  );
  return [...events] as MessagesEvent[];
}

function rowCount(event: MessagesEvent): number {
  return event.messages.length + event.workLog.length;
}

beforeEach(() => {
  mocks.watchResults = [];
  mocks.backgroundPollerStart.mockClear();
  mocks.backgroundPollerStart.mockImplementation(async (_sessionFile: string, _emit: (event: ConversationEvent) => void) => ({
    refresh: vi.fn(async () => undefined),
    forceReplay: vi.fn(async () => undefined),
    stop: vi.fn(),
  }));
  mocks.subagentPollerStart.mockReset();
  mocks.subagentPollerStart.mockImplementation(async () => ({ refresh: vi.fn(async () => undefined), stop: vi.fn() }));
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('streamClaudeTranscript (PAN-4558)', () => {
  it('opens with a bounded windowed snapshot', async () => {
    mocks.initialParse.mockResolvedValue(parse(400));
    const [first] = await firstEvents(1);
    expect(first!.snapshot).toBe(true);
    expect(rowCount(first!)).toBe(75);
    expect(first!.window).toMatchObject({ hasOlder: true, transcript: TRANSCRIPT });
    expect(first!.reset).toBeUndefined();
  });

  it('sends an appended line as a projected delta', async () => {
    mocks.initialParse.mockResolvedValue(parse(10));
    const appended = parse(0, 2000, [{ id: 't11', createdAt: at(11), label: 'Bash', tone: 'tool', result: 'x'.repeat(9_000), sequence: 11 }]);
    mocks.watchResults = [appended];
    const [, delta] = await firstEvents(2);
    expect(delta!.snapshot).toBe(false);
    expect(delta!.window).toBeUndefined();
    expect(delta!.workLog.map((w) => w.id)).toEqual(['t11']);
    expect(delta!.workLog[0]!.result).toBeUndefined();
    expect(delta!.workLog[0]!.resultBytes).toBe(9_000);
  });

  it('windows a reset snapshot from the watcher', async () => {
    mocks.initialParse.mockResolvedValue(parse(10, 5000));
    mocks.watchResults = [parse(400, 100)];
    const [, reset] = await firstEvents(2);
    expect(reset!.snapshot).toBe(true);
    expect(reset!.reset).toBe(true);
    expect(rowCount(reset!)).toBe(75);
    expect(reset!.window?.hasOlder).toBe(true);
  });

  it('sends only new rows on a resume that matches the transcript', async () => {
    mocks.initialParse.mockResolvedValue(parse(400));
    const [first] = await firstEvents(1, { afterSequence: 396, openIds: [], transcript: TRANSCRIPT });
    expect(first!.snapshot).toBe(false);
    expect(first!.metadataSnapshot).toBe(true);
    expect(first!.window).toBeUndefined();
    expect([...first!.messages.map((m) => m.id), ...first!.workLog.map((w) => w.id)].sort()).toEqual(['m398', 't397', 't399']);
  });

  it('sends a windowed reset snapshot when the resume names another transcript', async () => {
    mocks.initialParse.mockResolvedValue(parse(400));
    const [first] = await firstEvents(1, { afterSequence: 396, openIds: [], transcript: '0:0' });
    expect(first!.snapshot).toBe(true);
    expect(first!.reset).toBe(true);
    expect(rowCount(first!)).toBe(75);
    expect(first!.window?.transcript).toBe(TRANSCRIPT);
  });

  // PAN-2652 W6: a switch to a forked session replaces the view, but an empty file never wipes it.
  it('marks the first snapshot reset when opened with { reset: true } and no resume', async () => {
    mocks.initialParse.mockResolvedValue(parse(10));
    const events = await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined, undefined, { reset: true }).pipe(Stream.take(1), Stream.runCollect),
    );
    const first = [...events][0] as MessagesEvent;
    expect(first.snapshot).toBe(true);
    expect(first.reset).toBe(true);
  });

  it('does not mark an empty first snapshot reset even when opened with { reset: true }', async () => {
    mocks.initialParse.mockResolvedValue(parse(0, 0));
    const events = await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined, undefined, { reset: true }).pipe(Stream.take(1), Stream.runCollect),
    );
    const first = [...events][0] as MessagesEvent;
    expect(first.snapshot).toBe(true);
    expect(first.reset).toBeUndefined();
  });
});

describe('background task polling (PAN-6386)', () => {
  it('starts the background-task poller once for a main transcript (no agentId)', async () => {
    mocks.initialParse.mockResolvedValue(parse(10));
    await firstEvents(1);
    expect(mocks.backgroundPollerStart).toHaveBeenCalledTimes(1);
    expect(mocks.backgroundPollerStart.mock.calls[0]![0]).toBe(sessionFile);
  });

  it('does not start the background-task poller for a subagent stream (agentId set)', async () => {
    mocks.initialParse.mockResolvedValue(parse(10));
    await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, 'subagent-1').pipe(Stream.take(1), Stream.runCollect),
    );
    expect(mocks.backgroundPollerStart).not.toHaveBeenCalled();
  });

  it("calls the poller's refresh after offering the watcher's delta or reset snapshot", async () => {
    const backgroundEvent: ConversationEvent = {
      kind: 'backgroundTasks',
      tasks: [{ toolUseId: 'toolu_order', taskId: 'task_order', status: 'running', tail: 'x', outputBytes: 1, truncated: false }],
    };
    mocks.backgroundPollerStart.mockImplementation(async (_sessionFile: string, emit: (event: ConversationEvent) => void) => ({
      refresh: vi.fn(async () => {
        // No prior await: runs synchronously up to this point when invoked,
        // so it lands right after the caller's own `offer(...)` call.
        emit(backgroundEvent);
      }),
      forceReplay: vi.fn(async () => {
        emit(backgroundEvent);
      }),
      stop: vi.fn(),
    }));
    mocks.initialParse.mockResolvedValue(parse(10));
    mocks.watchResults = [parse(0, 2000, [{ id: 't11', createdAt: at(11), label: 'Bash', tone: 'tool', result: 'x', sequence: 11 }])];

    const events = await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined).pipe(Stream.take(3), Stream.runCollect),
    );
    const [initialSnapshot, delta, afterRefresh] = [...events] as ConversationEvent[];
    expect(initialSnapshot!.kind).toBe('messages');
    expect(delta!.kind).toBe('messages');
    expect(afterRefresh).toEqual(backgroundEvent);
  });

  it("calls the poller's forceReplay, not refresh, after a watcher-driven reset snapshot", async () => {
    const refresh = vi.fn(async () => undefined);
    const forceReplay = vi.fn(async () => undefined);
    mocks.backgroundPollerStart.mockImplementation(async () => ({ refresh, forceReplay, stop: vi.fn() }));
    mocks.initialParse.mockResolvedValue(parse(10, 5000));
    mocks.watchResults = [parse(400, 100)];

    await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined).pipe(Stream.take(2), Stream.runCollect),
    );

    expect(forceReplay).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('stops the background-task poller when the stream stops', async () => {
    const stop = vi.fn();
    mocks.backgroundPollerStart.mockImplementation(async () => ({
      refresh: vi.fn(async () => undefined),
      forceReplay: vi.fn(async () => undefined),
      stop,
    }));
    mocks.initialParse.mockResolvedValue(parse(10));

    await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined).pipe(Stream.take(1), Stream.runCollect),
    );
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("surfaces a backgroundTasks event the mocked poller emits through its emit argument, unchanged", async () => {
    const backgroundEvent: ConversationEvent = {
      kind: 'backgroundTasks',
      tasks: [{ toolUseId: 'toolu_echo', taskId: 'task_echo', status: 'completed', exitCode: 0, tail: 'hello', outputBytes: 5, truncated: false }],
    };
    mocks.backgroundPollerStart.mockImplementation(async (_sessionFile: string, emit: (event: ConversationEvent) => void) => {
      emit(backgroundEvent);
      return { refresh: vi.fn(async () => undefined), forceReplay: vi.fn(async () => undefined), stop: vi.fn() };
    });
    mocks.initialParse.mockResolvedValue(parse(10));

    const events = await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined).pipe(Stream.take(2), Stream.runCollect),
    );
    const [, echoed] = [...events] as ConversationEvent[];
    expect(echoed).toEqual(backgroundEvent);
  });
});

describe('subagent listing does not block deltas (PAN-6467)', () => {
  type SubagentPoller = { refresh: () => Promise<void>; stop: () => void };

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  it('emits a watcher delta while the first subagent listing has not finished (PAN-6467)', async () => {
    mocks.subagentPollerStart.mockImplementation(() => new Promise<SubagentPoller>(() => undefined));
    mocks.initialParse.mockResolvedValue(parse(10));
    mocks.watchResults = [parse(0, 2000, [{ id: 't11', createdAt: at(11), label: 'Bash', tone: 'tool', result: 'x', sequence: 11 }])];

    const [first, delta] = await firstEvents(2);
    expect(first!.snapshot).toBe(true);
    expect(delta!.snapshot).toBe(false);
    expect(delta!.workLog.map((w) => w.id)).toEqual(['t11']);
    expect(mocks.subagentPollerStart).toHaveBeenCalledTimes(1);
  });

  it('stops a subagent poller that becomes ready after the stream closed (PAN-6467)', async () => {
    const pending = deferred<SubagentPoller>();
    mocks.subagentPollerStart.mockImplementation(() => pending.promise);
    mocks.initialParse.mockResolvedValue(parse(10));

    await firstEvents(1);
    const stop = vi.fn();
    pending.resolve({ refresh: vi.fn(async () => undefined), stop });
    await pending.promise;
    await Promise.resolve();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('forwards the subagents event once the first listing finishes', async () => {
    const subagentsEvent: ConversationEvent = {
      kind: 'subagents',
      subagents: [{ agentId: 'a1', agentType: 'general-purpose', description: 'scan', toolUseId: 'toolu_a1', spawnDepth: 1, status: 'running' }],
    };
    let emit: ((event: ConversationEvent) => void) | undefined;
    const listing = deferred<SubagentPoller>();
    mocks.subagentPollerStart.mockImplementation((_file, _pending, captured) => {
      emit = captured;
      return listing.promise;
    });
    mocks.initialParse.mockResolvedValue(parse(10));

    const events = Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, undefined).pipe(Stream.take(2), Stream.runCollect),
    );
    await vi.waitFor(() => expect(emit).toBeDefined());
    emit!(subagentsEvent);
    listing.resolve({ refresh: vi.fn(async () => undefined), stop: vi.fn() });
    const [first, second] = [...(await events)] as ConversationEvent[];
    expect(first!.kind).toBe('messages');
    expect(second).toEqual(subagentsEvent);
  });
});

describe('stream diagnostic log lines (PAN-6467)', () => {
  type SubagentPoller = { refresh: () => Promise<void>; stop: () => void };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function linesStarting(spy: { mock: { calls: unknown[][] } }, prefix: string): string[] {
    return spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith(prefix));
  }

  it('logs one open line and one close line per stream', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.initialParse.mockResolvedValue(parse(10));
    mocks.watchResults = [parse(0, 2000, [{ id: 't11', createdAt: at(11), label: 'Bash', tone: 'tool', result: 'x', sequence: 11 }])];

    await firstEvents(2);

    const open = linesStarting(log, '[conv-stream] open ');
    expect(open).toHaveLength(1);
    expect(open[0]).toContain('[conv-stream] open conv first=snapshot messages=5 workLog=5 initialParseMs=');
    const close = linesStarting(log, '[conv-stream] close ');
    expect(close).toHaveLength(1);
    expect(close[0]).toMatch(/^\[conv-stream\] close conv deltas=1 lifetimeMs=\d+$/);
  });

  it('logs first=resume when the resume matches', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.initialParse.mockResolvedValue(parse(400));

    await firstEvents(1, { afterSequence: 396, openIds: [], transcript: TRANSCRIPT });

    const open = linesStarting(log, '[conv-stream] open ');
    expect(open).toHaveLength(1);
    expect(open[0]).toContain('first=resume messages=1 workLog=2');
  });

  it('names the subagent in the open and close lines of an agent stream', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.initialParse.mockResolvedValue(parse(10));

    await Effect.runPromise(
      streamClaudeTranscript(sessionFile, 'conv', null, 'sub-1').pipe(Stream.take(1), Stream.runCollect),
    );

    expect(linesStarting(log, '[conv-stream] open conv agent=sub-1 first=snapshot')).toHaveLength(1);
    expect(linesStarting(log, '[conv-stream] close conv agent=sub-1 deltas=0')).toHaveLength(1);
  });

  async function listingWarnings(resolveAfterMs: number): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let resolveListing!: (poller: SubagentPoller) => void;
    const listing = new Promise<SubagentPoller>((resolve) => { resolveListing = resolve; });
    mocks.subagentPollerStart.mockImplementation(() => listing);
    mocks.initialParse.mockResolvedValue(parse(10));

    await firstEvents(1);
    await vi.advanceTimersByTimeAsync(resolveAfterMs);
    resolveListing({ refresh: vi.fn(async () => undefined), stop: vi.fn() });
    await listing;
    await Promise.resolve();
    return warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('first subagent listing took'));
  }

  it('warns when the first subagent listing takes over 5 s', async () => {
    const warnings = await listingWarnings(SLOW_SUBAGENT_LISTING_MS + 1);
    expect(warnings).toEqual([`[conv-stream] conv: first subagent listing took ${SLOW_SUBAGENT_LISTING_MS + 1} ms; deltas were not blocked`]);
  });

  it('does not warn when the first subagent listing finishes in 100 ms', async () => {
    expect(await listingWarnings(100)).toEqual([]);
  });
});
