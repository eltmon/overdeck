import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineKey } from '@overdeck/contracts';
import type { ChatMessage } from '../../chat-types';
import type { MessagesTimelineRow } from '../../MessagesTimeline.logic';
import { ConversationQuestionsProvider } from '../../questions/ConversationQuestions';
import { ConversationBookmarksProvider, useConversationBookmarks } from '../../bookmarks/ConversationBookmarks';
import { useTimelineJump } from '../../messagesTimeline/useTimelineJump';
import { MessageBars, type MessageBarsProps } from '../MessageBars';
import { useBarJump } from '../useBarJump';
import { createVisibleRange } from '../visibleRange';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const user = (i: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `m${i}`, role: 'user', text: `message ${i}`, createdAt: at(i), sequence: i, kind: 'typed', ...extra });
const key = (i: number): TimelineKey => [at(i), i, 0, `m${i}`];
const mixed = [
  user(1, { kind: 'handoff', text: 'Read the brief' }),
  user(2),
  user(3, { kind: 'agent', senderName: 'Review' }),
  user(4, { kind: 'agent' }),
  user(5, { kind: 'system' }),
  user(6),
];
const boundaries = [{ id: 'c1', timestamp: at(7) }];

/** A timeline box of this size, as the browser would report it. */
function box(width: number, height: number): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperties(el, { clientWidth: { value: width }, clientHeight: { value: height } });
  return el;
}

type Props = Partial<Pick<MessageBarsProps, 'messages' | 'compactBoundaries'>> & { hasOlder?: boolean; width?: number; height?: number };

function setup(initial: Props = {}, inner: (props: { children: ReactNode }) => ReactNode = ({ children }) => children) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{inner({ children })}</QueryClientProvider>;
  const visibleRange = createVisibleRange();
  const land = vi.fn();
  const probeRenders = vi.fn();
  // Stands for a timeline row: it renders whenever the timeline does.
  function Probe() {
    probeRenders();
    return null;
  }
  function Timeline({ width = 1000, height = 800, messages = mixed, compactBoundaries = boundaries, hasOlder = false }: Props) {
    const jump = useBarJump();
    const rows = messages.map((message) => ({ kind: 'message', id: message.id, createdAt: message.createdAt, message }) as MessagesTimelineRow);
    useTimelineJump({ request: jump.request, rows, hasOlder, land, settle: jump.settle });
    return (
      <>
        <Probe />
        <MessageBars conversationName="conv-a" scrollRef={{ current: box(width, height) }} visibleRange={visibleRange} messages={messages} compactBoundaries={compactBoundaries} history={{ hasOlder, transcript: '1:2' }} jump={jump} />
      </>
    );
  }
  const view = render(<Timeline {...initial} />, { wrapper });
  return { ...view, visibleRange, land, probeRenders, update: (props: Props) => view.rerender(<Timeline {...props} />) };
}

const column = () => screen.queryByRole('navigation', { name: 'Messages in this conversation' });
const bars = () => [...document.querySelectorAll<HTMLElement>('[data-bar]')];
const names = () => bars().map((bar) => bar.getAttribute('aria-label'));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  // No outline: the marks come from the loaded rows.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__;
});

describe('when the column shows', () => {
  it.each<[string, Props, boolean]>([
    ['3 marks at 848 px', { width: 848, height: 240, messages: [user(1), user(2), user(3)], compactBoundaries: [] }, true],
    ['2 marks', { messages: [user(1), user(2)], compactBoundaries: [] }, false],
    ['847 px wide', { width: 847 }, false],
    ['239 px high', { height: 239 }, false],
  ])('%s', (_name, props, shows) => {
    setup(props);
    expect(column() !== null).toBe(shows);
  });

  it('never in the phone app', () => {
    (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
    setup();
    expect(column()).toBeNull();
  });
});

describe('the bars', () => {
  it('have the four looks and a name each, and a system message has none', () => {
    setup();
    expect(bars().map((bar) => bar.dataset.kind)).toEqual(['handoff', 'typed', 'agent', 'agent', 'typed', 'compaction']);
    expect(names()).toEqual([
      'Jump to handoff: Read the brief',
      'Jump to message: message 2',
      'Jump to message from Review: message 3',
      'Jump to message from another agent: message 4',
      'Jump to message: message 6',
      'Jump to compaction',
    ]);
  });

  it('share a place when there are too many, and say how many more there are', () => {
    setup({ height: 240, messages: Array.from({ length: 30 }, (_, i) => user(i, { kind: i === 1 ? 'typed' : 'agent', senderName: 'Lead' })), compactBoundaries: [] });
    expect(bars()).toHaveLength(15);
    expect(names()[0]).toBe('Jump to message: message 1 and 1 more');
    expect(names()[1]).toBe('Jump to message from Lead: message 2 and 1 more');
  });

  it('add one for a new message', () => {
    const { update } = setup();
    update({ messages: [...mixed, user(8, { text: 'One more' })] });
    expect(names().at(-1)).toBe('Jump to message: One more');
  });

  it('come from the outline for messages that are not loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      supported: true, transcript: '1:2', complete: true,
      rows: [{ position: 0, messageId: 'old', at: at(0), kind: 'typed', preview: 'The first one' }],
    })));
    setup({ hasOlder: true });
    await vi.waitFor(() => expect(names()[0]).toBe('Jump to message: The first one'));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('say when older messages are not listed', () => {
    const { update } = setup({ hasOlder: true });
    expect(screen.getByRole('img', { name: 'Older messages are not listed until they are loaded' })).toBeTruthy();
    update({ hasOlder: false });
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('what is on screen', () => {
  it('marks its bars and the current one', () => {
    const { visibleRange } = setup();
    act(() => visibleRange.set({ first: key(2), last: key(3) }));
    expect(bars().map((bar) => bar.dataset.onScreen)).toEqual([undefined, 'true', 'true', undefined, undefined, undefined]);
    expect(bars().findIndex((bar) => bar.getAttribute('aria-current') === 'true')).toBe(1);
  });

  it('renders no timeline row for 50 changes of the range', () => {
    const { visibleRange, probeRenders } = setup({ messages: Array.from({ length: 60 }, (_, i) => user(i)) });
    const before = probeRenders.mock.calls.length;
    for (let i = 0; i < 50; i++) act(() => visibleRange.set({ first: key(i), last: key(i + 3) }));
    expect(bars().filter((bar) => bar.dataset.onScreen)).toHaveLength(4);
    expect(probeRenders).toHaveBeenCalledTimes(before);
  });
});

describe('jumping', () => {
  it('lands on the message of a clicked bar and keeps the focus on the bar', () => {
    const { land } = setup();
    const bar = bars()[2]!;
    bar.focus();
    fireEvent.click(bar);
    expect(land.mock.calls).toEqual([[2, 'm3']]);
    expect(document.activeElement).toBe(bars()[2]);
  });

  it('is one tab stop, and Up, Down, Home and End move between bars', () => {
    setup();
    expect(bars().filter((bar) => bar.tabIndex === 0)).toHaveLength(1);
    const press = (name: string) => {
      fireEvent.keyDown(document.activeElement!, { key: name });
      return bars().indexOf(document.activeElement as HTMLElement);
    };
    act(() => bars()[2]!.focus());
    expect([press('ArrowUp'), press('ArrowDown'), press('Home'), press('ArrowUp'), press('End'), press('ArrowDown')]).toEqual([1, 2, 0, 0, 5, 5]);
    expect(bars().map((bar) => bar.tabIndex)).toEqual([-1, -1, -1, -1, -1, 0]);
  });

  it('goes to the previous and next typed message with the buttons', () => {
    const { land, visibleRange } = setup();
    act(() => visibleRange.set({ first: key(3), last: key(4) }));
    fireEvent.click(screen.getByRole('button', { name: 'Next message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous message' }));
    expect(land.mock.calls.map(([, id]) => id)).toEqual(['m6', 'm2']);
  });
});

describe('a report that waits (PAN-7734)', () => {
  it('has a bar at its place, and a click goes to the report', async () => {
    const waits = { question: 'Should I start them?', messageId: 'm3', position: 3, at: at(3) };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/questions')
      ? Response.json({ complete: true, tracksSeen: true, rows: [
        { id: 'm3', messageId: 'm3', position: 3, at: at(3), label: 'Two mistakes.', answer: null, isNew: false, asks: true, waits },
      ] })
      : new Response('{}', { status: 404 }))));
    const messages = [user(1), user(2), { ...user(3, { role: 'assistant', text: 'Two mistakes. Should I start them?' }), kind: undefined }, user(4)] as ChatMessage[];
    const { land } = setup({ messages, compactBoundaries: [] }, ({ children }) => (
      <ConversationQuestionsProvider conversationName="conv-a" messages={messages} workLog={[]} isWorking={false} onOpen={() => {}}>{children}</ConversationQuestionsProvider>
    ));
    await vi.waitFor(() => expect(names()).toEqual([
      'Jump to message: message 1', 'Jump to message: message 2', 'Jump to question: Should I start them?. It waits for you', 'Jump to message: message 4',
    ]));
    expect(bars().map((bar) => bar.dataset.answer)).toEqual([undefined, undefined, 'waits', undefined]);
    fireEvent.click(bars()[2]!);
    expect(land.mock.calls).toEqual([[2, 'm3']]);
  });
});

describe('bookmarks', () => {
  it('get a bar in their colour, and a tick on a shared bar, as soon as they are added', async () => {
    const saved: object[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/outline')) return new Response('{}', { status: 404 });
      if (init?.method !== 'PUT') return Response.json({ bookmarks: saved });
      const bookmark = { messageId: 'a7', label: 'Answer', messageCreatedAt: at(7), createdAt: at(8), updatedAt: at(8) };
      saved.push(bookmark);
      return Response.json({ bookmark });
    }));
    let add: (() => Promise<boolean>) | undefined;
    function Adder() {
      const context = useConversationBookmarks();
      add = () => context!.add('a7', 'Answer', at(7));
      return null;
    }
    const { update } = setup({ compactBoundaries: [] }, ({ children }) => (
      <ConversationBookmarksProvider conversationName="conv-a"><Adder />{children}</ConversationBookmarksProvider>
    ));
    expect(bars().some((bar) => bar.dataset.bookmarked)).toBe(false);
    await act(async () => { await add!(); });
    await vi.waitFor(() => expect(bars().at(-1)?.dataset).toMatchObject({ bar: 'a7', kind: 'bookmark', bookmarked: 'true' }));
    expect(names().at(-1)).toBe('Jump to bookmark: Answer');
    expect(screen.queryByTestId('bookmark-tick')).toBeNull();

    // 29 typed messages and the bookmark share 15 bars: the bookmarked bar looks like the typed message.
    update({ height: 240, compactBoundaries: [], messages: Array.from({ length: 29 }, (_, i) => user(i === 7 ? 100 : i)) });
    expect(screen.getAllByTestId('bookmark-tick')).toHaveLength(1);
    expect(bars().every((bar) => bar.dataset.kind === 'typed')).toBe(true);
  });
});
