/** PAN-4641 WI-11: scheduled-message labels, timeline mapping and the client hook's requests. */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePageStatusPush } from '../../../lib/pageStatusPush';
import {
  applyScheduledStamps,
  keepForStart,
  scheduledSendLabel,
  scheduledToChatMessages,
  useScheduledLimitRefresh,
  useScheduledMessages,
  type ScheduledMessage,
} from '../scheduledMessages';

const NOW = new Date(2026, 8, 2, 12, 0);

function message(overrides: Partial<ScheduledMessage> = {}): ScheduledMessage {
  return {
    id: 7,
    conversationName: 'conv-a',
    text: 'continue please',
    status: 'pending',
    notBefore: new Date(2026, 8, 2, 17, 0).toISOString(),
    resetSource: 'quota-limits',
    limitWindow: 'five_hour',
    attempts: 0,
    lastError: null,
    createdAt: new Date(2026, 8, 2, 11, 0).toISOString(),
    updatedAt: new Date(2026, 8, 2, 11, 0).toISOString(),
    sentAt: null,
    deliveredAt: null,
    ...overrides,
  };
}

describe('scheduledSendLabel', () => {
  it('names the 5-hour and weekly windows', () => {
    expect(scheduledSendLabel(message(), NOW)).toBe('Sends at about 17:00 (when your 5-hour limit resets)');
    expect(scheduledSendLabel(message({ limitWindow: 'seven_day' }), NOW)).toBe('Sends at about 17:00 (when your weekly limit resets)');
    expect(scheduledSendLabel(message({ limitWindow: null, resetSource: 'message-text' }), NOW))
      .toBe('Sends at about 17:00 (when your usage limit resets)');
  });

  it('prefixes a weekday when the send time is not today', () => {
    const tomorrow = new Date(2026, 8, 3, 9, 30);
    const weekday = tomorrow.toLocaleDateString([], { weekday: 'short' });
    expect(scheduledSendLabel(message({ notBefore: tomorrow.toISOString() }), NOW))
      .toBe(`Sends at about ${weekday} 09:30 (when your 5-hour limit resets)`);
  });

  it('covers the fallback, no-limit, sending, failed and unknown wordings', () => {
    expect(scheduledSendLabel(message({ resetSource: 'fallback', notBefore: new Date(2026, 8, 2, 12, 15).toISOString() }), NOW))
      .toBe('Tries again at about 12:15 (reset time unknown)');
    expect(scheduledSendLabel(message({ resetSource: null, limitWindow: null }), NOW)).toBe('Sends within a minute');
    expect(scheduledSendLabel(message({ status: 'sending' }), NOW)).toBe('Sending…');
    expect(scheduledSendLabel(message({ status: 'failed', lastError: 'Session has ended' }), NOW)).toBe('Not sent: Session has ended');
    expect(scheduledSendLabel(message({ status: 'unknown' }), NOW)).toBe('Delivery not confirmed');
  });
});

describe('scheduledToChatMessages', () => {
  it('maps rows to scheduled user bubbles', () => {
    const row = message();
    expect(scheduledToChatMessages([row])).toEqual([{
      id: 'scheduled-7',
      role: 'user',
      text: 'continue please',
      createdAt: row.createdAt,
      deliveryState: 'scheduled',
      scheduled: row,
    }]);
  });
});

describe('keepForStart (PAN-8248)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /** Answers the POSTs in turn, and tells the ids they carried. */
  function stubPosts(...answers: (() => Response)[]) {
    const ids: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return Response.json({ supported: true, limit: null, messages: [] });
      const body = JSON.parse(String(init.body)) as { clientMessageId: string; forStart: boolean };
      expect(body.forStart).toBe(true);
      ids.push(body.clientMessageId);
      return answers.shift()!();
    }));
    return ids;
  }
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const kept = () => Response.json({ message: {} }, { status: 201 });
  const started = () => Response.json({ error: 'started', code: 'already-started' }, { status: 409 });

  it('sends the same text under the same id until the server answered', async () => {
    const ids = stubPosts(lost, kept, kept);
    await expect(keepForStart('conv-lost', 'hello')).rejects.toThrow();
    await expect(keepForStart('conv-lost', 'hello')).resolves.toBe(true);
    await expect(keepForStart('conv-lost', 'hello')).resolves.toBe(true);
    expect(ids[0]).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('gives another text, another conversation and a message after the start a new id', async () => {
    const ids = stubPosts(lost, lost, started, kept);
    await expect(keepForStart('conv-one', 'hello')).rejects.toThrow();
    await expect(keepForStart('conv-two', 'hello')).rejects.toThrow();
    await expect(keepForStart('conv-one', 'hello there')).resolves.toBe(false);
    await expect(keepForStart('conv-one', 'hello there')).resolves.toBe(true);
    expect(new Set(ids).size).toBe(4);
  });
});

describe('useScheduledMessages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(snapshot: unknown) {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('makes no request when disabled', () => {
    const fetchMock = stubFetch({ supported: true, limit: null, messages: [] });
    const { result } = renderHook(() => useScheduledMessages('conv-disabled', false));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.supported).toBe(false);
  });

  it('hands on the first kept text only when the server names one (PAN-8248)', async () => {
    for (const [name, field] of [['conv-text', { firstStartText: 'hi' }], ['conv-none', { firstStartText: null }], ['conv-old', {}]] as const) {
      stubFetch({ supported: true, limit: null, messages: [message()], ...field });
      const { result, unmount } = renderHook(() => useScheduledMessages(name, true));
      await waitFor(() => expect(result.current.messages).toHaveLength(1));
      expect([name, 'firstStartText' in result.current, result.current.firstStartText])
        .toEqual([name, 'firstStartText' in field, (field as { firstStartText?: string | null }).firstStartText]);
      unmount();
    }
  });

  it('loads the queue and sends each mutation to its route', async () => {
    const fetchMock = stubFetch({ supported: true, limit: null, messages: [message()] });
    const { result, unmount } = renderHook(() => useScheduledMessages('conv a', true));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(result.current.supported).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/conversations/conv%20a/scheduled-messages');

    await act(async () => { await result.current.schedule('hello'); });
    await act(async () => { await result.current.edit(7, 'edited'); });
    await act(async () => { await result.current.cancel(7); });

    const writes = fetchMock.mock.calls
      .filter(([, init]) => init?.method)
      .map(([input, init]) => [init?.method, String(input), init?.body ?? null]);
    expect(writes).toEqual([
      ['POST', '/api/conversations/conv%20a/scheduled-messages', JSON.stringify({ message: 'hello' })],
      ['PATCH', '/api/conversations/conv%20a/scheduled-messages/7', JSON.stringify({ message: 'edited' })],
      ['DELETE', '/api/conversations/conv%20a/scheduled-messages/7', null],
    ]);
    unmount();
  });

  describe('while the server pushes the stamps (PAN-7355)', () => {
    const MINUTE = 60_000;
    const row = message({ updatedAt: new Date(1_000).toISOString() });
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    let reads: () => number;
    let answer: Record<string, unknown>;
    let unmount: () => void;

    async function open(name: string, first: Record<string, unknown> = {}) {
      answer = { supported: true, limit: null, messages: [row], ...first };
      const fetchMock = vi.fn(async () => Response.json(answer));
      vi.stubGlobal('fetch', fetchMock);
      const view = renderHook(({ signal }: { signal: string }) => {
        useScheduledLimitRefresh(name, signal);
        return useScheduledMessages(name, true);
      }, { initialProps: { signal: 'idle' } });
      unmount = view.unmount;
      await wait(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockClear();
      reads = () => { const count = fetchMock.mock.calls.length; fetchMock.mockClear(); return count; };
      return view;
    }
    beforeEach(() => {
      vi.useFakeTimers();
      usePageStatusPush.setState({ pushed: new Set(['scheduledMessages']) });
    });
    afterEach(() => {
      unmount();
      usePageStatusPush.setState({ pushed: new Set() });
      vi.useRealTimers();
    });

    it('reads every 5 minutes, and every 15 s once they are not pushed', async () => {
      await open('conv-safety');
      await wait(5 * MINUTE - 1_000);
      expect(reads()).toBe(0);
      await wait(1_000);
      expect(reads()).toBe(1);
      usePageStatusPush.setState({ pushed: new Set() });
      await wait(MINUTE);
      expect(reads()).toBe(4);
    });

    it('reads once for a stamp that differs from the queue it holds', async () => {
      const { result } = await open('conv-stamp');
      const stamps = async (next: Record<string, string>) => { act(() => applyScheduledStamps(next)); await wait(0); return reads(); };
      expect(await stamps({ 'conv-stamp': '1-1000', 'conv-other': '3-7' })).toBe(0);
      answer = { ...answer, messages: [row, { ...row, id: 8, updatedAt: new Date(2_000).toISOString() }] };
      expect(await stamps({ 'conv-stamp': '2-2000' })).toBe(1);
      expect(result.current.messages).toHaveLength(2);
      expect(await stamps({ 'conv-stamp': '2-2000' })).toBe(0);
      answer = { ...answer, messages: [] };
      expect(await stamps({})).toBe(1);
      expect(await stamps({})).toBe(0);
    });

    it('reads once when the reset time has passed', async () => {
      const resetsAt = new Date(Date.now() + MINUTE).toISOString();
      await open('conv-reset', { limit: { limited: true, resetsAt, window: null, source: null, errorAt: resetsAt } });
      await wait(MINUTE - 1_000);
      expect(reads()).toBe(0);
      answer = { ...answer, limit: { limited: false, resetsAt, window: null, source: null, errorAt: resetsAt } };
      await wait(MINUTE);
      expect(reads()).toBe(1);
    });

    it('reads once when the sign of a limit changed, and not for its first value', async () => {
      const { rerender } = await open('conv-signal');
      rerender({ signal: 'limited' });
      await wait(0);
      expect(reads()).toBe(1);
      rerender({ signal: 'limited' });
      await wait(MINUTE);
      expect(reads()).toBe(0);
    });
  });

  it('throws the server error from a refused mutation', async () => {
    const fetchMock = stubFetch({ supported: true, limit: null, messages: [] });
    const { result, unmount } = renderHook(() => useScheduledMessages('conv-refused', true));
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ error: '/pan commands cannot be scheduled', code: 'command-not-schedulable' }), { status: 422 }));
    await expect(result.current.schedule('/pan status')).rejects.toThrow('/pan commands cannot be scheduled');
    unmount();
  });

  it('answers the empty snapshot when the request fails', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const { result, unmount } = renderHook(() => useScheduledMessages('conv-broken', true));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current).toMatchObject({ supported: false, limit: null, messages: [] });
    unmount();
  });
});
