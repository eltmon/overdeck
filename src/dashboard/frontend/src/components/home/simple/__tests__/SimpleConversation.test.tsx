/** PAN-8319 WI-4: the conversation in the simple view: one line, then the result beside it. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeTimelineCursor, timelineKeyOfMessage, type ThingResult } from '@overdeck/contracts';

import type { BrowserStreamViewProps } from '../../../Stage/panes/browser/BrowserStreamView';
import type { ChatMessage, ConversationWindow, WorkLogEntry } from '../../../chat/chat-types';
import type { Conversation } from '../../../CommandDeck/conversation-types';
import { useComposerStore } from '../../../../lib/composerStore';
import { thingResultQueryKey } from '../useThingResult';
import { SimpleConversation } from '../SimpleConversation';

const stream = vi.hoisted(() => ({ props: null as BrowserStreamViewProps | null, sent: [] as unknown[], focus: vi.fn() }));
vi.mock('../../../Stage/panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: (props: BrowserStreamViewProps) => {
    stream.props = props;
    useImperativeHandle(props.ref, () => ({
      send: (input) => { stream.sent.push(input); return true; },
      pageBoxToLocal: () => null, canvas: () => null, focusKeyboard: stream.focus, blurKeyboard: () => undefined,
    }));
    return <div data-testid="stream">{props.tabId}</div>;
  },
}));
vi.mock('../../../chat/useConversationMessagesStream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../chat/useConversationMessagesStream')>()),
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
}));
vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
const send = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../../../lib/composerSend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/composerSend')>()),
  sendConversationMessage: send,
}));

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const ROW = { id: 7, name: 'conv-1', tmuxSession: 'conv-1', cwd: '/home/me/Overdeck/Small game', sessionAlive: true, createdAt: ago(100), endedAt: null, spawnError: null } as Conversation;
const PAGE = { title: 'Space game', version: 'v1', changedAt: ago(30) };
const RESULT: ThingResult = { name: 'Small game', kind: 'game', page: PAGE, viewer: 'ready', here: true, opens: true, ended: true };
const SAID: ChatMessage = { id: 'u1', role: 'user', text: 'A small game with a spaceship', createdAt: ago(90) };
const ANSWER: ChatMessage = { id: 'a1', role: 'assistant', text: 'Catch the stars with the arrow keys.', createdAt: ago(20), completedAt: ago(20) };

let result: ThingResult;
let transcript: { messages: ChatMessage[]; workLog: WorkLogEntry[]; window?: ConversationWindow };
/** The answer to the read of the rows before the window. */
let earlier: () => Response | Promise<Response>;
let client: QueryClient;
let posts: string[];
let waits: unknown[];
let status: Record<string, number>;

function answerTo(url: string, init?: RequestInit): Response | Promise<Response> {
  if (init?.method === 'POST' || init?.method === 'PUT') {
    posts.push(url);
    if (status[url]) return Response.json({ error: 'no' }, { status: status[url] });
    if (url.endsWith('/result/tab')) return Response.json({ tabId: 'tab-1' });
    if (url === '/api/home-view') return Response.json({ view: 'everything', choice: null, answered: true, offerSimple: true });
    return url.endsWith('/open') ? new Response(null, { status: 204 }) : Response.json({});
  }
  if (url.includes('/messages?before=')) return earlier();
  if (url.endsWith('/messages')) return Response.json({ ...transcript, streaming: false });
  if (url.endsWith('/result')) return Response.json(result);
  if (url.endsWith('/files')) return Response.json({ state: 'there', place: ['Home', 'Overdeck', 'Small game'], files: [{ name: 'index.html', folder: false }], more: 0, here: true, opens: true });
  if (url.endsWith('/pending-input')) return Response.json(waits);
  if (url.includes('/scheduled')) return Response.json({ messages: [], awaitingStart: false });
  return Response.json({});
}

function show(row: Conversation = ROW) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(thingResultQueryKey('conv-1'), result);
  const ui = (now: ThingResult) => <QueryClientProvider client={client}><SimpleConversation conversation={row} result={now} /></QueryClientProvider>;
  const view = render(ui(result));
  // `App` hands the newest result down.
  client.getQueryCache().subscribe(() => {
    const now = client.getQueryData<ThingResult>(thingResultQueryKey('conv-1'));
    if (now && now !== result) { result = now; queueMicrotask(() => act(() => view.rerender(ui(now)))); }
  });
}
const control = (controller: 'you' | 'unclaimed') =>
  ({ type: 'control', canOperate: true, controller, agent: null, generation: 1, dialog: null }) as const;
const button = (name: string) => screen.getByRole('button', { name });
/** Past the two answers of the server that end a turn. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(4_500));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stream.props = null;
  stream.sent = [];
  stream.focus.mockClear();
  send.mockClear();
  posts = [];
  waits = [];
  status = {};
  result = { ...RESULT };
  transcript = { messages: [SAID, ANSWER], workLog: [] };
  useComposerStore.setState({ byConversation: {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => answerTo(String(input), init)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('while it is being made', () => {
  it.each([
    ['game', 'Making your game…'], ['page', 'Making your page…'], ['unknown', 'Making it…'],
  ] as const)('shows the sentence, one line for a %s and closed details, and no box and no result', async (kind, line) => {
    result = { ...RESULT, kind, ended: false };
    transcript = { messages: [SAID], workLog: [{ id: 'w', createdAt: ago(40), label: 'x', tone: 'tool', toolTitle: 'Bash', toolInput: { command: 'ls -la' } }] };
    show();
    expect(await screen.findByText(line)).toBeVisible();
    expect(screen.getByText('A small game with a spaceship')).toBeVisible();
    expect(screen.getByText('Show details').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Did a step')).toBeInTheDocument();
    expect(screen.queryByText(/ls -la/)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
    expect(posts).not.toContain('/api/conversations/conv-1/result/tab');
  });
});

describe('when it is ready', () => {
  it('says so after the second answer of the server, with the thing beside it', async () => {
    show();
    await screen.findByText('A small game with a spaceship');
    expect(screen.queryByText('Your game is ready.')).toBeNull();
    expect(screen.queryByText('Making your game…')).toBeNull();
    await settle();
    expect(screen.getByText('Your game is ready.')).toBeVisible();
    expect(screen.getByText('Catch the stars with the arrow keys.')).toBeVisible();
    const thing = screen.getByRole('region', { name: 'Space game' });
    expect(within(thing).getByRole('heading', { name: 'Space game' })).toBeVisible();
    expect(within(thing).getByTestId('stream')).toHaveTextContent('tab-1');
    expect(within(thing).getAllByRole('button').map((entry) => entry.textContent)).toEqual(['Play', 'Change something', 'Show the files']);
  });

  it('does not say so while a turn goes on that only looks finished', async () => {
    result = { ...RESULT, ended: false };
    show();
    await settle();
    await settle();
    expect(screen.queryByText('Your game is ready.')).toBeNull();
  });

  it('plays with Enter once it has control, and starts again after a reload', async () => {
    show();
    await settle();
    act(() => stream.props!.onControl!(control('unclaimed')));
    expect(stream.sent).toEqual([{ type: 'takeControl' }]);
    act(() => stream.props!.onControl!(control('you')));
    stream.sent = [];
    fireEvent.click(button('Play'));
    expect(stream.focus).toHaveBeenCalled();
    expect(stream.sent).toMatchObject([{ type: 'key', action: 'down', key: 'Enter' }, { type: 'key', action: 'up', key: 'Enter' }]);

    stream.sent = [];
    fireEvent.click(button('Start again'));
    expect(stream.sent).toEqual([{ type: 'reload' }]);
    for (const tag of ['Loading', 'Success']) {
      act(() => stream.props!.onOutput!({ type: 'tab', snapshot: { navStatus: { _tag: tag } } } as never));
    }
    expect(stream.sent).toMatchObject([{ type: 'reload' }, { action: 'down', key: 'Enter' }, { action: 'up', key: 'Enter' }]);
  });

  it('asks for another tab when the tab is gone, and shows what the page itself asks', async () => {
    show();
    await settle();
    const tabs = () => posts.filter((url) => url.endsWith('/result/tab')).length;
    expect(tabs()).toBe(1);
    act(() => stream.props!.onGone!());
    await waitFor(() => expect(tabs()).toBe(2));
    act(() => stream.props!.onOutput!({ ...control('you'), dialog: { type: 'alert', message: 'You won', defaultValue: '', origin: '' } }));
    expect(screen.getByText('You won')).toBeVisible();
    fireEvent.click(button('OK'));
    expect(stream.sent).toContainEqual({ type: 'dialog', accept: true });
  });

  it('opens a web page in the browser of the person, and lists the files', async () => {
    result = { ...RESULT, kind: 'page' };
    show();
    await settle();
    expect(screen.getByText('Your page is ready.')).toBeVisible();
    fireEvent.click(button('Open'));
    await waitFor(() => expect(posts).toContain('/api/conversations/conv-1/result/open'));
    fireEvent.click(button('Show the files'));
    expect(await screen.findByText('index.html')).toBeVisible();
    fireEvent.click(button('Hide the files'));
    expect(screen.queryByText('index.html')).toBeNull();
  });
});

describe('a change', () => {
  it('keeps the old result in place, then shows the new version in the same frame', async () => {
    show();
    await settle();
    fireEvent.click(button('Change something'));
    expect(screen.getByRole('textbox', { name: 'What should be different?' })).toHaveFocus();
    expect(button('Make it easier')).toBeVisible();
    result = { ...result, ended: false };
    fireEvent.click(button('Make it slower'));
    expect(await screen.findByText('Changing it…')).toBeVisible();
    expect(screen.getByText('Make it slower')).toBeVisible();
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-1');
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(send).toHaveBeenCalledWith('conv-1', 'Make it slower', undefined, undefined, undefined, expect.objectContaining({ clientMessageId: expect.any(String) }));
    expect(posts.filter((url) => url.endsWith('/result/tab'))).toHaveLength(1);

    const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    transcript = { ...transcript, messages: [SAID, ANSWER, { id: 'u2', role: 'user', text: 'Make it slower', createdAt: later(0) }, { id: 'a2', role: 'assistant', text: 'It is slower.', createdAt: later(1), completedAt: later(1) }] };
    const changed = { ...RESULT, page: { ...PAGE, version: 'v2', changedAt: later(1) } };
    vi.mocked(fetch).mockImplementation(async (input, init) => String(input).endsWith('/result') ? Response.json(changed) : answerTo(String(input), init));
    await settle();
    await settle();
    expect(screen.getByText('Done.')).toBeVisible();
    expect(screen.getByText('It is slower.')).toBeVisible();
    expect(screen.getByText('Your game is ready.')).toBeVisible();
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-1');
    await waitFor(() => expect(posts.filter((url) => url.endsWith('/result/tab'))).toHaveLength(2));
  });

  it('sends the text of the box with Enter, and starts a session again that has ended', async () => {
    show({ ...ROW, sessionAlive: false, endedAt: ago(5) });
    await settle();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Bigger rocks' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(posts).toContain('/api/conversations/conv-1/resume');
  });
});

describe('without a page or without the viewer', () => {
  it('shows the answer with the files below it, and no empty place', async () => {
    result = { ...RESULT, kind: 'unknown', page: null, opens: false };
    show();
    await settle();
    expect(screen.getByText('Catch the stars with the arrow keys.')).toBeVisible();
    expect(screen.queryByText('It is ready.')).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getAllByRole('button').map((entry) => entry.textContent)).toEqual(['Show everything', 'Show the files', 'Send']);
  });

  it.each([
    ['getting', true, 'Soon you can see it here too. You can open it in your browser now.'],
    ['cannot', true, 'You can open it in your browser.'],
    ['cannot', false, 'You can open it on the computer that Overdeck runs on.'],
  ] as const)('says what is possible when the viewer is "%s" (at this computer: %s)', async (viewer, here, line) => {
    result = { ...RESULT, viewer, here, opens: here };
    show();
    await settle();
    expect(screen.getByText(line)).toBeVisible();
    expect(screen.queryByTestId('stream')).toBeNull();
    expect(posts.some((url) => url.endsWith('/result/tab'))).toBe(false);
    if (!here) return expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    fireEvent.click(button('Play'));
    await waitFor(() => expect(posts).toContain('/api/conversations/conv-1/result/open'));
  });
});

describe('a question and a failure', () => {
  it('stand in the conversation, in place of the line', async () => {
    result = { ...RESULT, page: null, ended: false };
    transcript = { messages: [SAID], workLog: [] };
    waits = [{ name: 'conv-1', pendingAskUserQuestion: { toolUseId: 't', askedAt: ago(1), questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Blue' }] }] } }];
    show();
    expect(await screen.findByText('Which color?')).toBeVisible();
    expect(screen.getByText('A small game with a spaceship')).toBeVisible();
    expect(screen.queryByText('Making your game…')).toBeNull();
  });

  it('shows one line for a turn that failed, and sends its message again', async () => {
    transcript = { messages: [SAID], workLog: [{ id: 'w', createdAt: ago(5), label: 'Turn failed', tone: 'error' }] };
    show();
    expect(await screen.findByText('This did not work, and it is not your fault. Your message is saved.')).toBeVisible();
    fireEvent.click(button('Try again'));
    expect(await screen.findByText('Making your game…')).toBeVisible();
    expect(screen.getAllByText('A small game with a spaceship')).toHaveLength(1);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it('keeps the thing, its answer and the message when a change does not go out', async () => {
    send.mockRejectedValueOnce(new Error('no'));
    show();
    await settle();
    fireEvent.click(button('Change something'));
    fireEvent.click(button('Make it slower'));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.getByText('Make it slower')).toBeVisible();
    expect(screen.getByText('Your game is ready.')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Space game' })).toBeVisible();
  });
});

it('has a way back to Home, left of "Show everything"', async () => {
  show();
  const home = await screen.findByRole('link', { name: 'Make something else' });
  expect(home).toHaveAttribute('href', '/');
  expect(home.compareDocumentPosition(button('Show everything')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('stores "Show everything" for the whole Overdeck', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Show everything' }));
  await waitFor(() => expect(posts).toContain('/api/home-view'));
});

describe('a conversation with more rows than one read gives', () => {
  const ready = () => screen.queryByText('Your game is ready.');
  const CHANGE: ChatMessage = { id: 'u2', role: 'user', text: 'Make it slower', createdAt: ago(15) };
  const CHANGED_ANSWER: ChatMessage = { id: 'a2', role: 'assistant', text: 'It is slower now.', createdAt: ago(10), completedAt: ago(10) };
  const windowFrom = (row: ChatMessage): ConversationWindow => ({ cursor: encodeTimelineCursor(timelineKeyOfMessage(row)), hasOlder: true });
  const page = (...messages: ChatMessage[]) => Response.json({ messages, workLog: [], window: { cursor: null, hasOlder: false } });

  beforeEach(() => {
    result = { ...RESULT, page: { ...PAGE, changedAt: ago(11) } };
    transcript = { messages: [CHANGE, CHANGED_ANSWER], workLog: [], window: windowFrom(CHANGE) };
    earlier = () => page(SAID, ANSWER);
  });

  it('shows every message of the person, and the change is no first game', async () => {
    let answer!: (response: Response) => void;
    earlier = () => new Promise((resolve) => { answer = resolve; });
    show();
    await screen.findByText('Make it slower');
    await settle();
    expect(screen.getByText('It is slower now.')).toBeVisible();
    expect(ready()).toBeNull();
    answer(page(SAID, ANSWER));
    expect(await screen.findByText('A small game with a spaceship')).toBeVisible();
    expect(screen.getByText('Catch the stars with the arrow keys.')).toBeVisible();
    await settle();
    expect(screen.getByText('Done.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('offers the earlier messages when they could not be read', async () => {
    const works = earlier;
    earlier = () => Response.json({ error: 'no' }, { status: 500 });
    show();
    const again = await screen.findByRole('button', { name: 'Show earlier messages' });
    await settle();
    expect(screen.queryByText('A small game with a spaceship')).toBeNull();
    expect(ready()).toBeNull();
    earlier = works;
    fireEvent.click(again);
    expect(await screen.findByText('A small game with a spaceship')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('"Try again" sends the message that stands before a long turn', async () => {
    earlier = () => Response.json({ error: 'no' }, { status: 500 });
    const step: WorkLogEntry = { id: 'w1', createdAt: ago(12), label: 'x', tone: 'tool', toolTitle: 'Bash' };
    const stopped: WorkLogEntry = { id: 'w2', createdAt: ago(9), label: 'Turn failed', tone: 'error' };
    transcript = { messages: [], workLog: [step, stopped], window: windowFrom(CHANGED_ANSWER) };
    show({ ...ROW, sessionAlive: true, spawnError: 'x' } as Conversation);
    await screen.findByRole('button', { name: 'Show earlier messages' });
    earlier = () => page(SAID, ANSWER, CHANGE);
    fireEvent.click(button('Try again'));
    await waitFor(() => expect(send).toHaveBeenCalledWith('conv-1', 'Make it slower', undefined, undefined, undefined, expect.anything()));
  });
});
