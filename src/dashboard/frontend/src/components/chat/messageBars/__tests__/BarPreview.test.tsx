import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeTimelineCursor, type TimelineKey } from '@overdeck/contracts';
import type { ChatMessage } from '../../chat-types';
import type { TimelineJumpState } from '../../messagesTimeline/useTimelineJump';
import { BarPreview } from '../BarPreview';
import type { BarJump } from '../useBarJump';
import { groupMarks, type Mark } from '../marks';
import { MessageBars } from '../MessageBars';
import { createVisibleRange } from '../visibleRange';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const key = (i: number): TimelineKey => [at(i), i, 0, `m${i}`];
const row = (i: number, role: 'user' | 'assistant', text: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `m${i}`, role, text, createdAt: at(i), sequence: i, ...(role === 'user' ? { kind: 'typed' as const } : {}), ...extra });
const mark = (i: number, extra: Partial<Mark> = {}): Mark =>
  ({ messageId: `m${i}`, key: key(i), kind: 'typed', preview: `question ${i}`, turnEnd: key(i + 5), ...extra });
const loaded = [row(1, 'user', 'question 1'), row(2, 'assistant', 'first'), row(3, 'assistant', 'the **answer**'), row(6, 'user', 'next', { kind: 'system' }), row(7, 'assistant', 'later')];

let fetchMock: ReturnType<typeof vi.fn>;

function show(marks: Mark[], { messages = loaded, jumpState = null }: { messages?: ChatMessage[]; jumpState?: TimelineJumpState | null } = {}) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <BarPreview group={groupMarks(marks, 1)[0]!} jumpState={jumpState} messages={messages} pagePath="/api/conversations/a/messages" style={{}} />
    </QueryClientProvider>,
  );
}
const text = () => screen.getByRole('tooltip').textContent;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => Response.json({ messages: [row(1, 'assistant', 'before the mark'), row(22, 'assistant', 'read from disk')], workLog: [], window: { cursor: null, hasOlder: true } }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('BarPreview', () => {
  it('shows the message and the last answer of its turn from the loaded rows, with no request', async () => {
    show([mark(1)]);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(text()).toContain('question 1');
    expect(text()).toContain('the **answer**');
    expect(text()).not.toContain('later');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Mark>, string]>([
    ['the sender of an agent message', { kind: 'agent', senderName: 'Lead the epic' }, 'From Lead the epic'],
    ['an agent without a name', { kind: 'agent' }, 'From another agent'],
    ['the label of a bookmark', { bookmark: { label: 'Decision' } }, 'Decision'],
    ['a compaction', { kind: 'compaction', preview: '' }, 'Conversation compacted'],
  ])('shows %s', (_name, extra, expected) => {
    show([mark(1, extra)]);
    expect(text()).toContain(expected);
  });

  it('says how many more messages share the bar', () => {
    show([mark(1), mark(2, { kind: 'agent' }), mark(3, { kind: 'agent' })]);
    expect(text()).toContain('2 more messages');
  });

  it.each<[TimelineJumpState, string]>([
    ['loading', 'Loading earlier messages…'],
    ['missing', 'This message was not found in the transcript.'],
  ])('says when the jump is %s', (jumpState, expected) => {
    show([mark(1)], { jumpState });
    expect(screen.getByRole('status').textContent).toBe(expected);
  });

  it('reads one small page after 200 ms for a turn that is not loaded', async () => {
    show([mark(20)], { messages: [row(90, 'user', 'recent')] });
    await act(() => vi.advanceTimersByTimeAsync(199));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(text()).toContain('read from disk');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost');
    expect(decodeTimelineCursor(url.searchParams.get('before')!)).toEqual(key(25));
    expect(url.searchParams.get('limit')).toBe('10');
  });

  it('shows no answer for the last turn of an outline', async () => {
    show([mark(20, { turnEnd: null })], { messages: [row(90, 'user', 'recent')] });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the preview of a bar', () => {
  it('opens when the bar is pointed at, and closes without a request when the pointer leaves within 200 ms', async () => {
    const scroll = document.createElement('div');
    Object.defineProperties(scroll, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } });
    const jump: BarJump = { request: null, state: null, jumpTo: vi.fn(), settle: vi.fn() };
    fetchMock.mockImplementation(async (url: string) => String(url).includes('/outline')
      ? Response.json({ supported: true, transcript: '1:2', complete: true, rows: [0, 1, 2].map((i) => ({ position: i, messageId: `m${i}`, at: at(i), kind: 'typed', preview: `old ${i}` })) })
      : Response.json({ messages: [] }));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MessageBars conversationName="a" scrollRef={{ current: scroll }} visibleRange={createVisibleRange()} messages={[row(90, 'user', 'recent')]}
          compactBoundaries={[]} history={{ hasOlder: true, transcript: '1:2', pagePath: '/page' }} jump={jump} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(10));
    const requests = fetchMock.mock.calls.length;
    const bar = screen.getByRole('button', { name: 'Jump to message: old 1' });
    fireEvent.pointerEnter(bar);
    expect(text()).toContain('old 1');
    await act(() => vi.advanceTimersByTimeAsync(150));
    fireEvent.pointerLeave(bar.parentElement!);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  });
});
