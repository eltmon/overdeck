/** PAN-7135 WI-7: when a panel reports read and seen, and what a report does to the cached rows. */
import { useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetReadReportsForTests, sendReadAction, useConversationReadReports, useViewedConversations, withViewedRead,
} from './conversationReadReports';

interface Row { id: number; name: string; origin?: string; unread?: boolean; markedUnread?: boolean; newAnswerCount?: number }

let intersect: (isIntersecting: boolean) => void;
let focused: boolean;
let visibility: DocumentVisibilityState;
let posts: string[];
let answer: () => Response;
let client: QueryClient;

class FakeIntersectionObserver {
  constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    intersect = (isIntersecting) => act(() => callback([{ isIntersecting }]));
  }
  observe() {}
  disconnect() {}
}

function Panel({ conversation, enabled = true }: { conversation: Row; enabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useConversationReadReports(conversation, ref, enabled);
  return <div ref={ref} />;
}
const ui = (conversation: Row, enabled = true) => (
  <QueryClientProvider client={client}><Panel conversation={conversation} enabled={enabled} /></QueryClientProvider>
);
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const dispatch = (target: EventTarget, type: string) => act(() => { target.dispatchEvent(new Event(type)); });
/** The posted actions since the last call. */
const sent = () => posts.splice(0);

const a: Row = { id: 1, name: 'a', unread: false };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  _resetReadReportsForTests();
  focused = true;
  visibility = 'visible';
  posts = [];
  answer = () => Response.json({ unread: false, markedUnread: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    posts.push((JSON.parse(String(init.body)) as { action: string }).action);
    return answer();
  }));
});
afterEach(() => {
  cleanup(); // A panel in view reports when it unmounts: while fetch is still the fake.
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useConversationReadReports', () => {
  it('sends one read when the panel comes into view, unread or not, and keeps the request alive', async () => {
    render(ui({ ...a, unread: true }));
    expect(sent()).toEqual([]);
    intersect(true);
    intersect(true);
    await settle();
    expect(sent()).toEqual(['read']);
    expect(fetch).toHaveBeenCalledWith('/api/conversations/a/read-state', expect.objectContaining({ method: 'POST', keepalive: true }));
    expect(useViewedConversations.getState().viewed).toEqual({ a: 1 });
  });

  it.each([
    ['does not intersect', () => intersect(false)],
    ['is in a hidden document', () => { visibility = 'hidden'; intersect(true); }],
    ['is in a window without focus', () => { focused = false; intersect(true); }],
  ])('sends nothing while the panel %s', async (_name, arrange) => {
    render(ui(a));
    arrange();
    await settle();
    expect(sent()).toEqual([]);
  });

  it('needs no window focus in the phone app', async () => {
    vi.stubGlobal('__OVERDECK_NATIVE__', true);
    focused = false;
    render(ui(a));
    intersect(true);
    expect(sent()).toEqual(['read']);
  });

  it('sends one seen when the panel unmounts', () => {
    const view = render(ui(a));
    intersect(true);
    sent();
    view.unmount();
    expect(sent()).toEqual(['seen']);
    expect(useViewedConversations.getState().viewed).toEqual({});
  });

  it('sends seen when the document hides and read when it shows again', () => {
    render(ui(a));
    intersect(true);
    sent();
    visibility = 'hidden';
    dispatch(document, 'visibilitychange');
    dispatch(window, 'pagehide');
    expect(sent()).toEqual(['seen']);
    visibility = 'visible';
    dispatch(document, 'visibilitychange');
    expect(sent()).toEqual(['read']);
  });

  it('sends seen when another window takes focus, and nothing when an iframe of this page does', async () => {
    render(ui(a));
    intersect(true);
    sent();
    dispatch(window, 'blur');
    await settle();
    expect(sent()).toEqual([]);

    focused = false;
    dispatch(window, 'blur');
    await settle();
    expect(sent()).toEqual(['seen']);
    focused = true;
    dispatch(window, 'focus');
    expect(sent()).toEqual(['read']);
  });

  it('sends one seen when news arrives in view, and none out of view or for a conversation marked unread', async () => {
    const view = render(ui(a));
    view.rerender(ui({ ...a, unread: true }));
    expect(sent()).toEqual([]);
    view.rerender(ui(a));
    intersect(true);
    sent();
    view.rerender(ui({ ...a, unread: true }));
    view.rerender(ui({ ...a, unread: true }));
    await settle();
    expect(sent()).toEqual(['seen']);
    view.rerender(ui(a));
    view.rerender(ui({ ...a, unread: true, markedUnread: true }));
    await settle();
    expect(sent()).toEqual([]);
  });

  it('counts two panels of one conversation', () => {
    const first = render(ui(a));
    intersect(true);
    const second = render(ui(a));
    intersect(true);
    expect(useViewedConversations.getState().viewed).toEqual({ a: 2 });
    first.unmount();
    expect(useViewedConversations.getState().viewed).toEqual({ a: 1 });
    second.unmount();
    expect(useViewedConversations.getState().viewed).toEqual({});
  });

  it.each([
    ['an agent session', a, false],
    ['a linked row', { ...a, id: -4, origin: 'linked' }, true],
    ['a vault copy', { ...a, origin: 'vault' }, true],
    ['a placeholder without an id', { ...a, id: 0 }, true],
  ] as const)('sends nothing for %s', (_name, conversation, enabled) => {
    intersect = () => {};
    const view = render(ui(conversation, enabled));
    intersect(true);
    view.unmount();
    expect(sent()).toEqual([]);
  });

  it('sends nothing more after a 403', async () => {
    answer = () => Response.json({ error: 'forbidden' }, { status: 403 });
    const view = render(ui(a));
    intersect(true);
    await settle();
    expect(sent()).toEqual(['read']);
    view.unmount();
    expect(sent()).toEqual([]);
  });
});

describe('sendReadAction', () => {
  const rows = (): Row[] => [{ id: 1, name: 'a', unread: true }, { id: 2, name: 'b', unread: true }];

  it('cancels a running list read and changes the cached rows before the post', async () => {
    client.setQueryData(['conversations'], rows());
    client.setQueryData(['mobile-conversations'], rows());
    client.setQueryData(['mobile-conversation', '1'], rows()[0]);
    let finishList!: (list: Row[]) => void;
    const running = client.fetchQuery({ queryKey: ['conversations'], queryFn: () => new Promise<Row[]>((resolve) => { finishList = resolve; }) });
    running.catch(() => {});
    let atPost: unknown;
    answer = () => {
      atPost = client.getQueryData(['conversations']);
      return Response.json({ unread: false, markedUnread: false });
    };
    const before = client.getQueryData<Row[]>(['conversations'])!;
    await sendReadAction(client, 'a', 'read');
    finishList(rows());
    await settle();
    const after = client.getQueryData<Row[]>(['conversations'])!;
    expect(atPost).toBe(after);
    expect(after[0]).toMatchObject({ unread: false, markedUnread: false });
    expect(after[1]).toBe(before[1]);
    expect(client.getQueryData<Row[]>(['mobile-conversations'])![0]).toMatchObject({ unread: false });
    expect(client.getQueryData(['mobile-conversation', '1'])).toMatchObject({ unread: false });
  });

  it('keeps the count of new answers, except with all (PAN-7670)', async () => {
    client.setQueryData(['conversations'], [{ id: 1, name: 'a', unread: true, newAnswerCount: 2 }]);
    const count = () => client.getQueryData<Row[]>(['conversations'])![0]!.newAnswerCount;
    await sendReadAction(client, 'a', 'read');
    expect(count()).toBe(2);
    await sendReadAction(client, 'a', 'seen', ['m1']);
    expect(count()).toBe(2);
    await sendReadAction(client, 'a', 'read', 'all');
    expect(count()).toBe(0);
  });

  it('cancels nothing when no cached row changes, so a first load finishes', async () => {
    const cancel = vi.spyOn(client, 'cancelQueries');
    let finishList!: (list: Row[]) => void;
    const loading = client.fetchQuery({ queryKey: ['conversations'], queryFn: () => new Promise<Row[]>((resolve) => { finishList = resolve; }) });
    await sendReadAction(client, 'a', 'read');
    expect(cancel).not.toHaveBeenCalled();
    finishList(rows());
    await expect(loading).resolves.toHaveLength(2);
  });

  it('seen keeps the operator\'s own mark', async () => {
    client.setQueryData(['conversations'], [{ id: 1, name: 'a', unread: true, markedUnread: true }]);
    answer = () => Response.json({ unread: true, markedUnread: true });
    await sendReadAction(client, 'a', 'seen');
    expect(client.getQueryData<Row[]>(['conversations'])![0]).toMatchObject({ unread: true, markedUnread: true });
  });

  it('takes the server\'s answer, but leaves a later turn of a conversation in view to the next poll', async () => {
    answer = () => Response.json({ unread: true, markedUnread: false });
    client.setQueryData(['conversations'], rows());
    useViewedConversations.getState().enter('a');
    await sendReadAction(client, 'a', 'seen');
    expect(client.getQueryData<Row[]>(['conversations'])![0]).toMatchObject({ unread: false });
    useViewedConversations.getState().leave('a');
    await sendReadAction(client, 'a', 'seen');
    expect(client.getQueryData<Row[]>(['conversations'])![0]).toMatchObject({ unread: true });
  });

  it('rejects with the server\'s words', async () => {
    answer = () => Response.json({ error: 'Conversation not found' }, { status: 404 });
    await expect(sendReadAction(client, 'a', 'unread')).rejects.toMatchObject({ status: 404, message: 'Conversation not found' });
  });
});

it('withViewedRead hides the mark of a viewed row only, and keeps every other object', () => {
  const rows: Row[] = [{ id: 1, name: 'a', unread: true }, { id: 2, name: 'b', unread: true }, { id: 3, name: 'c', unread: true, markedUnread: true }];
  const shown = withViewedRead(rows, { a: 1, c: 1 });
  expect(shown.map((row) => row.unread)).toEqual([false, true, true]);
  expect(shown[1]).toBe(rows[1]);
  expect(shown[2]).toBe(rows[2]);
  expect(withViewedRead(rows, {})).toBe(rows);
});
