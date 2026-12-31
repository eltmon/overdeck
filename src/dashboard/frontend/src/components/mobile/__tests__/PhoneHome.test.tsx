/** PAN-7945: Home, the page of a project, and the tools of a project and a chat, on a machine that answers, refuses or is away. */
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DecisionsFreshness } from '../../../lib/useDecisions';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import { useConnectionState } from '../../../lib/connectionState';
import { publishConnectionBreaks } from '../../../lib/useConnectionBreak';
import MobileApp from '../MobileApp';
import { navigateMobilePath } from '../mobileNavigation';
import type { PhoneCapabilities } from '../phoneCapabilities';
import { phoneSlotKey } from '../phoneActions';
import { resetPhoneStarts } from '../phoneStart';

const feeds = vi.hoisted(() => ({ items: [] as unknown[], freshness: {} as unknown }));
vi.mock('../../../lib/useDecisions', async (original) => ({ ...(await original<object>()), useDecisionsFreshness: () => feeds.freshness, usePendingInputSubjects: () => [] }));
vi.mock('../../../lib/selectors/needsYou', () => ({ useNeedsYouItems: () => feeds.items }));
vi.mock('../../../lib/notificationPause', async (original) => ({ ...(await original<object>()), useNotificationPauseSync: () => {} }));
vi.mock('../../EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../NetworkLine', () => ({ NetworkLine: () => null }));
vi.mock('../../NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../push/TurnOnNotificationsButton', () => ({ TurnOnNotificationsButton: () => null, pushSupport: () => ({ ok: false }) }));
vi.mock('../browser/MobileBrowserFloat', () => ({ MobileBrowserFloat: () => null }));
vi.mock('../browser/MobileBrowserScreen', () => ({ MobileBrowserScreen: ({ owner }: { owner: { name?: string } | null }) => <h2>{`browser of ${owner?.name ?? 'the machine'}`}</h2> }));
vi.mock('../../chat/ConversationPanel', () => ({ ConversationPanel: ({ conversation }: { conversation: { title: string } }) => <p>{`panel of ${conversation.title}`}</p> }));
vi.mock('../MobileNeedsYou', () => ({ MobileNeedsYou: () => <h2>the questions</h2> }));
vi.mock('../MobileUsage', () => ({ MobileUsage: () => <h2>the usage</h2> }));
vi.mock('../MobilePipeline', () => ({ MobilePipeline: () => <h2>the pipeline</h2> }));
vi.mock('../MobileIssueSheet', () => ({ MobileIssueSheet: ({ issueId }: { issueId: string }) => <h2>{`the issue ${issueId}`}</h2> }));
vi.mock('../timelapse/MobileTimelapseScreen', () => ({ default: () => <h2>the timelapse</h2> }));

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const chat = (id: number, title: string, minutes: number, extra: object = {}) => ({
  id, name: `conv-${id}`, title, status: 'active', issueId: null, createdAt: ago(1_000), lastAttachedAt: null, lastActivityAt: ago(minutes),
  sessionAlive: true, cwd: '/p/alpha', projectKey: 'alpha', harness: 'codex', model: 'gpt-5.5', ...extra,
});
const PROJECTS = [{ key: 'alpha', name: 'Alpha', path: '/p/alpha' }, { key: 'beta', name: 'Beta', path: '/p/beta' }];
const APPROVE = (count: number, othersCanWrite: boolean) => ({
  decided: [], othersCanWrite, noticeSeen: true,
  entries: Array.from({ length: count }, (_, i) => ({ id: `e${i}`, kind: 'message', status: 'waiting' })),
});
const waiting = (id: string, extra: object = {}) => ({ key: id, title: id, ask: id, blocking: true, ...extra }) as unknown as NeedsYouItem;

type Answer = unknown | (() => Promise<Response>);
/** What the machine answers for each path; a function answers itself. */
let answers: Record<string, Answer>;
let posts: string[];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input), window.location.origin).pathname;
    const method = init?.method ?? 'GET';
    if (method !== 'GET') posts.push(`${method} ${path} ${String(init?.body ?? '')}`);
    const answer = answers[method === 'GET' ? path : `${method} ${path}`];
    if (answer === undefined) return json({ error: 'not found' }, 404);
    return typeof answer === 'function' ? (answer as () => Promise<Response>)() : json(answer);
  }));
}

const address = () => `${window.location.pathname}${window.location.search}`;
let queries: QueryClient;
function open(path: string, capabilities?: PhoneCapabilities) {
  window.history.pushState(null, '', path);
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBare(<QueryClientProvider client={queries}><MobileApp capabilities={capabilities} /></QueryClientProvider>);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const inList = (label: string) => within(screen.getByRole('list', { name: label }));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetPhoneStarts();
  feeds.items = [];
  feeds.freshness = { loaded: true, live: true, conversationsAt: NOW, refresh: vi.fn() } satisfies DecisionsFreshness;
  answers = {
    '/api/conversations': [chat(1, 'Older chat', 40), chat(2, 'Newest chat', 2, { isWorking: true, issueId: 'PAN-5' }), chat(3, 'Archived', 1, { archivedAt: ago(1) })],
    '/api/conversations/2': chat(2, 'Newest chat', 2, { issueId: 'PAN-5' }),
    '/api/registered-projects': PROJECTS,
    '/api/to-approve': APPROVE(2, true),
  };
  posts = [];
  stubFetch();
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false, hasSnapshot: true, liveSnapshot: true, lastLiveAt: NOW });
});

afterEach(() => {
  cleanup();
  publishConnectionBreaks({ entries: [] });
  vi.unstubAllGlobals();
});

describe('Home', () => {
  it('shows what waits and the newest chats with project, machine, status, model and harness', async () => {
    feeds.items = [waiting('a'), waiting('b')];
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a' });
    const chats = await screen.findByRole('list', { name: 'Recent chats' });
    const rows = within(chats).getAllByRole('button');
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('Newest chat'), expect.stringContaining('Older chat')]);
    await waitFor(() => expect(rows[0]).toHaveTextContent('Alpha · desk'));
    expect(rows[0]).toHaveTextContent('Working');
    expect(rows[0]).toHaveTextContent('Harness Codex, GPT-5.5');
    expect(rows[0]).toHaveTextContent('2m ago');
    expect(inList('Your work').getByRole('button', { name: /^Needs you/ })).toHaveTextContent(/2$/);
    expect(inList('Your work').getByRole('button', { name: /^To approve/ })).toHaveTextContent(/2$/);
  });

  it.each([
    [/^Newest chat/, '/m?conversation=2', 'panel of Newest chat'],
    [/^Needs you/, '/m', 'the questions'],
    [/^To approve/, '/m?tab=to-approve', 'Messages of other people, and what Overdeck wants to send. No model reads a message before you approve it or its countdown ends.'],
  ])('reaches %s in one tap', async (name, path, text) => {
    answers['/api/to-approve'] = APPROVE(0, true);
    open('/m?tab=home');
    fireEvent.click(await screen.findByRole('button', { name }));
    expect(address()).toBe(path);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('says on the row that the connection to Claude broke, on Home and on the page of the project (PAN-7651)', async () => {
    const entry = { id: 'x', kind: 'conversation', label: 'x', issueId: null, role: null, since: ago(1), tries: 0, reason: null };
    answers['/api/conversations'] = [chat(1, 'Mine', 40, { tmuxSession: 'conv-1' }), chat(2, 'Of an agent', 2, { tmuxSession: 'conv-2' })];
    answers['/api/connection-breaks'] = { entries: [{ ...entry, session: 'conv-1', state: 'operator' }, { ...entry, session: 'conv-2', state: 'continuing' }] };
    for (const [page, list] of [['/m?tab=home', 'Recent chats'], ['/m?tab=projects&project=alpha', 'Chats']] as const) {
      const { unmount } = open(page);
      const rows = within(await screen.findByRole('list', { name: new RegExp(list) }));
      expect(await rows.findByText('Connection to Claude broke, goes on by itself')).toBeVisible();
      expect(rows.getByText('Connection to Claude broke')).toBeVisible();
      expect(rows.queryByText('Idle')).toBeNull();
      unmount();
    }
  });

  it('gives a thread one row, at the time of its newest chat', async () => {
    answers['/api/conversations'] = [chat(1, 'The parent', 500), chat(2, 'A child', 3, { parentConversationId: 1 }), chat(4, 'Another', 10)];
    open('/m?tab=home');
    const rows = within(await screen.findByRole('list', { name: 'Recent chats' })).getAllByRole('button');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/The parent.*3m ago/);
  });

  it('names the machine of a chat of a linked machine', async () => {
    answers['/api/conversations'] = [chat(-1, 'Far away', 3, { name: '@env-b/conv-9', origin: 'linked', remoteName: 'conv-9', machineLabel: 'laptop', machineState: 'online', projectKey: null, cwd: null })];
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a' });
    fireEvent.click(await screen.findByRole('button', { name: /Far away.*laptop/ }));
    expect(new URLSearchParams(window.location.search).get('conversation')).toBe('@env-b/conv-9');
    // Its tools belong to the other machine.
    expect(await screen.findByText('panel of Far away')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chat tools' })).toBeNull();
  });
});

describe('To approve on Home', () => {
  it.each([
    ['a person who is not the owner', () => Promise.resolve(json({ error: 'forbidden' }, 403))],
    ['an older machine', () => Promise.resolve(json({ error: 'not found' }, 404))],
    ['an owner to whom nobody else can write', () => Promise.resolve(json(APPROVE(0, false)))],
  ])('leaves no label, number or page for %s', async (_who, answer) => {
    answers['/api/to-approve'] = answer;
    const view = open('/m?tab=home');
    await screen.findByRole('list', { name: 'Recent chats' });
    expect(inList('Your work').getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText(/approve/i)).toBeNull();
    view.unmount();
    sessionStorage.clear();
    open('/m?tab=to-approve&entry=e1');
    await waitFor(() => expect(address()).toBe('/m?tab=home'));
    expect(screen.queryByText(/approve/i)).toBeNull();
    expect(screen.getByRole('heading', { name: 'Your work' })).toBeInTheDocument();
  });

  it('says zero when somebody else can write and nothing waits', async () => {
    answers['/api/to-approve'] = APPROVE(0, true);
    open('/m?tab=home');
    expect(await screen.findByRole('button', { name: /^To approve/ })).toHaveTextContent('To approveNo message waits for you0');
  });
});

describe('zero, loading, failed and offline are different', () => {
  const needsYou = () => inList('Your work').getByRole('button', { name: /^Needs you/ }).textContent;

  it('zero', async () => {
    answers['/api/conversations'] = [];
    open('/m?tab=home');
    expect(await screen.findByText('No conversations yet.')).toBeInTheDocument();
    expect(needsYou()).toBe('Needs youNothing waits for you0');
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeEnabled();
  });

  it('loading', async () => {
    feeds.freshness = { loaded: false, live: false, conversationsAt: 0, refresh: vi.fn() };
    answers['/api/conversations'] = () => new Promise<Response>(() => {});
    open('/m?tab=home');
    expect(screen.getByText('Loading conversations…')).toBeInTheDocument();
    expect(needsYou()).toBe('Needs youReading what waits for you…–');
    expect(screen.queryByText('No conversations yet.')).toBeNull();
  });

  it('failed, with a way to read again', async () => {
    answers['/api/conversations'] = () => Promise.resolve(json({ error: 'broken' }, 500));
    open('/m?tab=home');
    expect(await screen.findByText('Couldn’t load conversations.')).toBeInTheDocument();
    answers['/api/conversations'] = [chat(1, 'Back again', 1)];
    press('Load the conversations again');
    expect(await screen.findByRole('button', { name: /Back again/ })).toBeInTheDocument();
  });

  it('offline with nothing read: connect again or switch machine, and no start', async () => {
    const reconnect = vi.fn();
    const openMachines = vi.fn();
    feeds.freshness = { loaded: false, live: false, conversationsAt: 0, refresh: vi.fn() };
    answers = {};
    useConnectionState.setState({ serverReachable: false, streamLive: false, lastLiveAt: null, reconnect });
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a', openMachines });
    const notice = within(screen.getByRole('alert', { name: 'Connection' }));
    expect(notice.getByRole('heading', { name: 'Can’t reach desk' })).toBeInTheDocument();
    expect(notice.getByText('Nothing was read from it yet.')).toBeInTheDocument();
    expect(needsYou()).toBe('Needs youNot known–');
    expect(await screen.findByText('Not known until desk answers.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled();
    await act(async () => press('Connect again'));
    expect(reconnect).toHaveBeenCalledTimes(1);
    press('Switch machine');
    expect(openMachines).toHaveBeenCalledTimes(1);
    act(() => useConnectionState.setState({ serverReachable: true, streamLive: true }));
    expect(screen.queryByRole('alert', { name: 'Connection' })).toBeNull();
  });

  it('offline later: keeps the chats and says from when they are', async () => {
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a' });
    await screen.findByRole('list', { name: 'Recent chats' });
    act(() => useConnectionState.setState({ serverReachable: false, streamLive: false, lastLiveAt: NOW - 5 * 60_000 }));
    expect(screen.getByText('What you see is from 5m ago.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Newest chat/ })).toBeInTheDocument();
  });

  it('empty in the phone app: start, or switch machine', async () => {
    answers['/api/conversations'] = [];
    const openMachines = vi.fn();
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a', openMachines });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch machine' }));
    expect(openMachines).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeEnabled();
  });
});

describe('a new conversation', () => {
  const POST = 'POST /api/conversations';
  const sheet = () => within(screen.getByRole('dialog', { name: 'New conversation' }));
  const choose = async (name: RegExp) => {
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    fireEvent.click(await sheet().findByRole('button', { name }));
  };

  it('asks for the project, newest first, names the machine, and opens the conversation', async () => {
    answers['/api/conversations'] = [chat(1, 'In beta', 1, { projectKey: 'beta', cwd: '/p/beta' }), chat(2, 'In alpha', 9)];
    answers[POST] = chat(9, 'New', 0);
    open('/m?tab=home', { machineLabel: 'desk', machineKey: 'env-a' });
    await screen.findByRole('list', { name: 'Recent chats' });
    press('New conversation');
    expect(sheet().getByText('It starts on desk, in the project you choose.')).toBeInTheDocument();
    await waitFor(() => expect(within(sheet().getByRole('list', { name: 'Projects' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Beta', 'Alpha']));
    fireEvent.click(sheet().getByRole('button', { name: 'Alpha' }));
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
    expect(posts).toEqual(['POST /api/conversations {"projectKey":"alpha"}']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('sends one request for two presses', async () => {
    let answer = (_: Response) => {};
    answers[POST] = () => new Promise<Response>((resolve) => { answer = resolve; });
    open('/m?tab=home');
    await choose(/^Alpha/);
    await waitFor(() => expect(posts).toHaveLength(1));
    fireEvent.click(sheet().getByRole('button', { name: /^Alpha.*Starting…/ }));
    await act(async () => answer(json(chat(9, 'New', 0))));
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
    expect(posts).toHaveLength(1);
  });

  it('shows the words of a machine that refuses, and lets try again', async () => {
    answers[POST] = () => Promise.resolve(json({ error: 'No default model is set.' }, 400));
    open('/m?tab=home');
    await choose(/^Alpha/);
    expect(await sheet().findByRole('alert')).toHaveTextContent('Couldn’t start a conversation: No default model is set.');
    answers[POST] = chat(9, 'New', 0);
    fireEvent.click(sheet().getByRole('button', { name: 'Alpha' }));
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
  });

  it('lost answer: finds the conversation in the list of the machine and offers it, without a second one', async () => {
    const rows = answers['/api/conversations'] as object[];
    answers[POST] = () => {
      answers['/api/conversations'] = [chat(9, 'It did start', 0), ...rows];
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    open('/m?tab=home');
    await choose(/^Alpha/);
    fireEvent.click(await sheet().findByRole('button', { name: 'Open the new conversation' }));
    expect(address()).toBe('/m?conversation=9');
    expect(posts).toHaveLength(1);
  });

  it('lost answer: does not offer a chat that somebody started on the computer before', async () => {
    const rows = answers['/api/conversations'] as object[];
    answers[POST] = () => Promise.reject(new TypeError('Failed to fetch'));
    // The page of a project, because the sheet of Home reads the list when it opens.
    open('/m?tab=projects&project=alpha');
    await screen.findByRole('list', { name: 'Chats' });
    // The phone has not read this one yet.
    answers['/api/conversations'] = [chat(8, 'From the computer', 0), ...rows];
    press('Start a conversation');
    expect(await screen.findByText(/its list has no new conversation. Try again./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open the new conversation' })).toBeNull();
  });

  it('lost answer: does not trust a read of the list that was already running', async () => {
    const rows = answers['/api/conversations'] as object[];
    let answerOld = () => {};
    answers[POST] = () => {
      answers['/api/conversations'] = () => new Promise<Response>((resolve) => { answerOld = () => resolve(json(rows)); });
      void queries.refetchQueries({ queryKey: ['mobile-conversations'] });
      answers['/api/conversations'] = [chat(9, 'It did start', 0), ...rows];
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    open('/m?tab=home');
    await choose(/^Alpha/);
    expect(await sheet().findByRole('button', { name: 'Open the new conversation' })).toBeInTheDocument();
    await act(async () => answerOld());
    expect(sheet().getByRole('button', { name: 'Open the new conversation' })).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });

  it('lost answer and no list: only "Check again" until the machine answers', async () => {
    const rows = answers['/api/conversations'];
    answers[POST] = () => {
      answers['/api/conversations'] = () => Promise.reject(new TypeError('Failed to fetch'));
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    open('/m?tab=home');
    await choose(/^Alpha/);
    expect(await sheet().findByText('The machine did not answer, so it is not known whether a conversation started.')).toBeInTheDocument();
    fireEvent.click(sheet().getByRole('button', { name: /^Alpha/ }));
    await act(async () => {});
    expect(posts).toHaveLength(1);
    answers['/api/conversations'] = rows;
    fireEvent.click(sheet().getByRole('button', { name: 'Check again' }));
    expect(await sheet().findByText(/its list has no new conversation. Try again./)).toBeInTheDocument();
    fireEvent.click(sheet().getByRole('button', { name: 'Alpha' }));
    await waitFor(() => expect(posts).toHaveLength(2));
  });

  it('does not take away the screen that somebody went to meanwhile', async () => {
    let answer = (_: Response) => {};
    answers[POST] = () => new Promise<Response>((resolve) => { answer = resolve; });
    open('/m?tab=home');
    await choose(/^Alpha/);
    await waitFor(() => expect(posts).toHaveLength(1));
    act(() => navigateMobilePath('/m?tab=usage'));
    await act(async () => answer(json(chat(9, 'New', 0))));
    expect(address()).toBe('/m?tab=usage');
  });
});

describe('the tools of a project and of a chat', () => {
  it.each([
    ['Codebase timelapse', '/m/timelapse?project=alpha'],
    ['Pipeline and issues', '/m/pipeline'],
    ['Browser', '/m/browser'],
    ['Usage', '/m?tab=usage'],
  ])('a project reaches %s in one tap from its page', async (tool, path) => {
    open('/m?tab=projects');
    fireEvent.click(await screen.findByRole('button', { name: /^Alpha.*2 chats/ }));
    expect(address()).toBe('/m?tab=projects&project=alpha');
    expect(await screen.findByRole('heading', { name: 'Alpha', level: 1 })).toBeInTheDocument();
    fireEvent.click(inList('Project tools').getByRole('button', { name: new RegExp(`^${tool}`) }));
    expect(address()).toBe(path);
  });

  it('a project starts a conversation and lists its own chats', async () => {
    answers['/api/conversations'] = [chat(1, 'In beta', 1, { projectKey: 'beta', cwd: '/p/beta' }), chat(2, 'In alpha', 9)];
    answers['POST /api/conversations'] = chat(9, 'New', 0);
    open('/m?tab=projects&project=alpha');
    const chats = await screen.findByRole('list', { name: 'Chats' });
    expect(within(chats).getAllByRole('button')).toHaveLength(1);
    press('Start a conversation');
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
    expect(posts).toEqual(['POST /api/conversations {"projectKey":"alpha"}']);
  });

  it('a project that is not on this machine says so', async () => {
    open('/m?tab=projects&project=gone', { machineLabel: 'desk', machineKey: 'env-a' });
    expect(await screen.findByText('desk has no project “gone”.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start a conversation' })).toBeNull();
  });

  it.each([
    [/^Browser/, '/m/browser?conversation=conv-2'],
    [/^PAN-5/, '/m/pipeline?issue=PAN-5'],
    [/^Alpha/, '/m?tab=projects&project=alpha'],
    [/^Usage/, '/m?tab=usage'],
  ])('a chat reaches %s in two taps', async (tool, path) => {
    open('/m?conversation=2');
    fireEvent.click(await screen.findByRole('button', { name: 'Chat tools' }));
    fireEvent.click(await within(screen.getByRole('dialog', { name: 'Chat tools' })).findByRole('button', { name: tool }));
    expect(address()).toBe(path);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the open tools of one chat never stay on screen for another chat', async () => {
    answers['/api/conversations/1'] = chat(1, 'Older chat', 40);
    open('/m?conversation=2');
    fireEvent.click(await screen.findByRole('button', { name: 'Chat tools' }));
    act(() => navigateMobilePath('/m?conversation=1'));
    expect(await screen.findByText('panel of Older chat')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(phoneSlotKey('env-a', { kind: 'conversation', id: 'c' })).not.toBe(phoneSlotKey('env-b', { kind: 'conversation', id: 'c' }));
    expect(phoneSlotKey('env-a', { kind: 'conversation', id: 'c' })).not.toBe(phoneSlotKey('env-a', { kind: 'project', id: 'c' }));
  });

  it('Tools has the tools of the machine, and the settings of the phone', async () => {
    const openSettings = vi.fn();
    const view = open('/m?tab=tools', { machineLabel: 'desk', machineKey: 'env-a', openSettings });
    expect(inList('Tools').getAllByRole('button').map((b) => b.querySelector('span span')?.textContent)).toEqual(['Browser', 'Pipeline and issues', 'Usage', 'Codebase timelapse', 'Settings']);
    fireEvent.click(inList('Tools').getByRole('button', { name: /^Settings/ }));
    expect(openSettings).toHaveBeenCalledTimes(1);
    view.unmount();
    open('/m?tab=tools');
    fireEvent.click(inList('Tools').getByRole('button', { name: /^Settings/ }));
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });
});
