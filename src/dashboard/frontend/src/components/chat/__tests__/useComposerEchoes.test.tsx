import { act, renderHook } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetComposerStore, useComposerStore } from '../../../lib/composerStore';
import { TURN_STALL_MS } from '../../../lib/workingPhase';
import { useComposerEchoes, hasRunningTool, PENDING_TOOL_BUSY_MS, type TranscriptSource } from '../useComposerEchoes';
import { useConnectionState } from '../../../lib/connectionState';
import type { MessagesResponse } from '../messagesQuery';
import type { ChatMessage, WorkLogEntry } from '../chat-types';

const CONV = 'echo-hook';
const EMPTY: ChatMessage[] = [];
const store = () => useComposerStore.getState();
// PAN-6644: the store defaults to phase 'delayed' (streamLive: false); every
// pre-existing test here expects the not-found/stall checks to run live.
const setLivePhase = () => useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });

describe('transcript confirmation delays', () => {
  beforeEach(() => { vi.useFakeTimers(); resetComposerStore(); setLivePhase(); });
  afterEach(() => { vi.useRealTimers(); });

  it('never turns accepted delivery into a failed send while the conversation is streaming', async () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], true));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000 + TURN_STALL_MS); });
    expect(result.current[0]).toMatchObject({ deliveryState: 'accepted', acknowledged: true });
    expect(store().byConversation[CONV].failed).toEqual([]);
  });

  it('moves a stalled accepted bubble to the not-found outbox once the conversation is not streaming (PAN-4247 AC1)', async () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(result.current).toEqual([]);
    expect(store().byConversation[CONV].failed).toMatchObject([
      { text: 'hello', notFoundInTranscript: true, deliveryUnknown: true, retryable: true },
    ]);
  });

  it('does not schedule the not-found timer while streaming, but does once streaming stops (PAN-4247 AC1)', async () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
    const { result, rerender } = renderHook(
      ({ streaming }) => useComposerEchoes(CONV, EMPTY, [], streaming),
      { initialProps: { streaming: true } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(store().byConversation[CONV].failed).toEqual([]);

    // The stall window already elapsed while streaming, so the newly armed
    // timer (re-evaluated on the streaming:false rerender) is due immediately.
    rerender({ streaming: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual([]);
    expect(store().byConversation[CONV].failed).toMatchObject([{ notFoundInTranscript: true }]);
  });

  it('labels an unacknowledged stall unknown without moving it into the failed outbox', async () => {
    store().addOptimistic(CONV, 'hello', 0);
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(result.current[0].deliveryState).toBe('unknown');
    expect(store().byConversation[CONV].failed).toEqual([]);
  });

  it('reconciles the failed outbox when a late echo arrives after switching back', () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().failSend(CONV, 'hello', 'prompt', { clientMessageId: 'id', deliveryUnknown: true });
    const { rerender } = renderHook(({ name, messages }) => useComposerEchoes(name, messages), {
      initialProps: { name: 'other', messages: EMPTY },
    });
    expect(store().byConversation[CONV].failed).toHaveLength(1);
    rerender({ name: CONV, messages: [{ id: 'echo', role: 'user', text: 'hello', createdAt: new Date().toISOString() }] });
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });
});

describe('server transcript check before not-found', () => {
  beforeEach(() => { vi.useFakeTimers(); resetComposerStore(); setLivePhase(); });
  afterEach(() => { vi.useRealTimers(); });

  const accept = () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
  };
  const response = (messages: ChatMessage[], streaming: boolean, workLog: WorkLogEntry[] = []): MessagesResponse =>
    ({ messages, workLog, streaming });
  // The panel's messages query: a real QueryClient, so fetchQuery's caching is in the loop.
  const sourceFor = (queryFn: TranscriptSource['queryFn'], staleTime = 30_000): TranscriptSource => ({
    queryClient: new QueryClient({ defaultOptions: { queries: { staleTime } } }),
    queryKey: ['conversation-messages', CONV],
    queryFn,
  });

  it('clears the bubble without a warning when the server transcript has the record but the live feed missed it', async () => {
    accept();
    const queryFn = vi.fn(async () => response(
      [{ id: 'echo', role: 'user', text: 'hello', createdAt: new Date(Date.now() + 1_000).toISOString() }],
      false,
    ));
    const source = sourceFor(queryFn);
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual([]);
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });

  it('does not warn while the server says the agent is working', async () => {
    accept();
    const queryFn = vi.fn(async () => response([], true));
    const source = sourceFor(queryFn);
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(result.current[0]).toMatchObject({ deliveryState: 'accepted' });
    expect(store().byConversation[CONV].failed).toEqual([]);
  });

  it('warns when the server transcript also lacks the record and the agent is idle', async () => {
    accept();
    const source = sourceFor(vi.fn(async () => response([], false)));
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(store().byConversation[CONV].failed).toMatchObject([{ text: 'hello', notFoundInTranscript: true }]);
  });

  it('reads the server even when the cached transcript is fresh', async () => {
    accept();
    const queryFn = vi.fn(async () => response([], false));
    // Cached data the client still calls fresh when the timer fires.
    const source = sourceFor(queryFn, Infinity);
    source.queryClient.setQueryData(source.queryKey, response([], false));
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('does not warn while the fresh read shows a running tool call but streaming false', async () => {
    accept();
    const now = Date.now();
    const queryFn = vi.fn(async () => response(
      [
        { id: 'u1', role: 'user', text: 'hello', createdAt: new Date(now - 6 * 60_000).toISOString() },
        { id: 'a1', role: 'assistant', text: 'ok', createdAt: new Date(now - 5 * 60_000).toISOString() },
      ],
      false,
      [{ id: 't1', tone: 'tool', label: 'Bash', createdAt: new Date(now - 5 * 60_000).toISOString() }],
    ));
    const source = sourceFor(queryFn);
    const { result } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(result.current[0]).toMatchObject({ deliveryState: 'accepted' });
    expect(store().byConversation[CONV].failed).toEqual([]);
  });

  it('warns when the only pending tool call is older than PENDING_TOOL_BUSY_MS', async () => {
    accept();
    const now = Date.now();
    const queryFn = vi.fn(async () => response(
      [],
      false,
      [{ id: 't1', tone: 'tool', label: 'Bash', createdAt: new Date(now - 31 * 60_000).toISOString() }],
    ));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(store().byConversation[CONV].failed).toMatchObject([{ text: 'hello', notFoundInTranscript: true }]);
  });

  it('rechecks a running tool and warns once it has aged past PENDING_TOOL_BUSY_MS, instead of never rechecking (CodeRabbit PAN-6644 thread 4954936932)', async () => {
    accept();
    // The transcript always reports the same tool, started at the moment of
    // the very first check — the retries below just let it age in place.
    let toolStartedAt: string | undefined;
    const queryFn = vi.fn(async () => {
      toolStartedAt ??= new Date().toISOString();
      return response([], false, [{ id: 't1', tone: 'tool', label: 'Bash', createdAt: toolStartedAt }]);
    });
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));

    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);

    const retries = Math.ceil(PENDING_TOOL_BUSY_MS / TURN_STALL_MS) + 1;
    for (let i = 0; i < retries; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
    expect(store().byConversation[CONV].failed).toMatchObject([{ text: 'hello', notFoundInTranscript: true }]);
  });

  it('does not warn when the server read fails, and checks again after another stall interval', async () => {
    accept();
    const queryFn = vi.fn<TranscriptSource['queryFn']>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response([], false));
    const source = sourceFor(queryFn);
    const { rerender } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(store().byConversation[CONV].failed).toEqual([]);
    // A re-render passes a new source object; that must not re-run the effect,
    // which would clear the retry timer and read again at once.
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    // The retry re-arms the timer on the re-render that act flushes; it is due at once.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(store().byConversation[CONV].failed).toMatchObject([{ notFoundInTranscript: true }]);
  });
});

describe('connection phase gates the not-found mark (PAN-6644)', () => {
  beforeEach(() => { vi.useFakeTimers(); resetComposerStore(); });
  afterEach(() => { vi.useRealTimers(); });

  const accept = () => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
  };
  const response = (messages: ChatMessage[], streaming: boolean): MessagesResponse => ({ messages, workLog: [], streaming });
  const sourceFor = (queryFn: TranscriptSource['queryFn']): TranscriptSource => ({
    queryClient: new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } }),
    queryKey: ['conversation-messages', CONV],
    queryFn,
  });

  it('does not warn and does not read the transcript while the phase is delayed (AC1)', async () => {
    accept();
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    const queryFn = vi.fn(async () => response([], false));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).not.toHaveBeenCalled();
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });

  it('warns once the phase returns to live and the read comes back idle with no record (AC2)', async () => {
    accept();
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    const queryFn = vi.fn(async () => response([], false));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).not.toHaveBeenCalled();

    // The WI-4 reconnect effect (PAN-6644) also reads on this same
    // delayed→live transition, so the stall-timer's own retry is not the
    // only caller once the phase flips back.
    act(() => { setLivePhase(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).toHaveBeenCalled();
    expect(store().byConversation[CONV].failed).toMatchObject([{ text: 'hello', notFoundInTranscript: true }]);
  });

  it('creates no not-found entry when the phase drops to unreachable while the read is in flight (AC3)', async () => {
    accept();
    setLivePhase();
    let resolveRead!: (value: MessagesResponse) => void;
    const queryFn = vi.fn(() => new Promise<MessagesResponse>((resolve) => { resolveRead = resolve; }));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(1);

    act(() => { useConnectionState.setState({ serverReachable: false, streamLive: true, restarting: false, sessionAuthFailed: false }); });
    await act(async () => {
      resolveRead(response([], false));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });
});

describe('reconnect re-read on phase return to live (PAN-6644 WI-4)', () => {
  beforeEach(() => { vi.useFakeTimers(); resetComposerStore(); });
  afterEach(() => { vi.useRealTimers(); });

  const response = (messages: ChatMessage[]): MessagesResponse => ({ messages, workLog: [], streaming: false });
  const sourceFor = (queryFn: TranscriptSource['queryFn']): TranscriptSource => ({
    queryClient: new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } }),
    queryKey: ['conversation-messages', CONV],
    queryFn,
  });
  const seedNotFound = (): string => {
    store().addOptimistic(CONV, 'hello', 0, { clientMessageId: 'id', echoBaselineIds: [] });
    store().acknowledgeOptimistic(CONV, 'hello', 'id');
    const createdAt = store().byConversation[CONV]!.optimistic[0]!.createdAt;
    store().markNotFoundInTranscript(CONV, 'optimistic-id');
    return createdAt;
  };

  it('re-reads and clears a not-found entry when the phase returns to live (AC1)', async () => {
    const createdAt = seedNotFound();
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    const queryFn = vi.fn(async () => response([
      { id: 'echo-1', role: 'user', text: 'hello', createdAt: new Date(Date.parse(createdAt) + 1_000).toISOString() },
    ]));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    act(() => { setLivePhase(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });

  it('retries the reconnect read after a failed attempt, and stops once the entry clears (CodeRabbit PAN-6644 thread 4954936957)', async () => {
    const createdAt = seedNotFound();
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    const queryFn = vi.fn<TranscriptSource['queryFn']>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response([
        { id: 'echo-1', role: 'user', text: 'hello', createdAt: new Date(Date.parse(createdAt) + 1_000).toISOString() },
      ]));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    act(() => { setLivePhase(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(store().byConversation[CONV]?.failed ?? []).toMatchObject([{ notFoundInTranscript: true }]);

    await act(async () => { await vi.advanceTimersByTimeAsync(TURN_STALL_MS); });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(store().byConversation[CONV]?.failed ?? []).toEqual([]);
  });

  it('does not read the transcript on a live→live render (AC2)', async () => {
    setLivePhase();
    const queryFn = vi.fn(async () => response([]));
    const source = sourceFor(queryFn);
    const { rerender } = renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    rerender();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('does not read the transcript on a delayed→live transition when nothing is waiting (AC3)', async () => {
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    const queryFn = vi.fn(async () => response([]));
    const source = sourceFor(queryFn);
    renderHook(() => useComposerEchoes(CONV, EMPTY, [], false, { ...source }));
    act(() => { setLivePhase(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(queryFn).not.toHaveBeenCalled();
  });
});

describe('hasRunningTool (PAN-6644)', () => {
  it('returns false for an empty transcript', () => {
    expect(hasRunningTool({ messages: [], workLog: [] })).toBe(false);
  });

  it('returns false when the newest work-log entry already has a result', () => {
    const now = Date.now();
    const workLog: WorkLogEntry[] = [
      { id: 't1', tone: 'tool', label: 'Bash', createdAt: new Date(now - 1_000).toISOString(), resultBytes: 10 },
    ];
    expect(hasRunningTool({ messages: [], workLog }, now)).toBe(false);
  });

  it('returns false when the newest entry is not a tool call, even if an earlier tool has no result', () => {
    const now = Date.now();
    const workLog: WorkLogEntry[] = [
      { id: 't1', tone: 'tool', label: 'Bash', createdAt: new Date(now - 2_000).toISOString() },
      { id: 'i1', tone: 'info', label: 'note', createdAt: new Date(now - 1_000).toISOString() },
    ];
    expect(hasRunningTool({ messages: [], workLog }, now)).toBe(false);
  });
});
