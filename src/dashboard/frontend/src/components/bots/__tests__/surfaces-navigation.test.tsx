/** PAN-8200 WI-1: the list beside the pages of Bots, against a small in-memory server that keeps the layout. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BotDirectoryEntry, EMPTY_MANAGED_BOT_LAYOUT, type ManagedBotChatView, type ManagedBotItem, type ManagedBotLayout, type ManagedBotLayoutView, type ManagedBotPlaceKey, type ManagedBotRoomSummary, type ManagedBotWaitingEffect, parseManagedBotLayout } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { NO_ACCESS } from '../../../lib/teammateRefusal';
import { BotsPage } from '../BotsPage';
import { goToBots, MANAGED_BOT_CHATS_QUERY_KEY } from '../managedBotChatsApi';
import { NavigationManagedBotSurfaces } from '../surfaces-navigation';

const AT = '2026-12-31T12:00:00.000Z';
const RUNTIME = { harness: 'claude-code' as const, model: 'claude-sonnet-5-6', effort: 'high' as const };
const bot = (id: string, name: string, over: object = {}): BotDirectoryEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: RUNTIME, projects: [], skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0, ...over,
});
const item = (id: string, botId: string, title: string, over: Partial<ManagedBotItem> = {}): ManagedBotItem => ({
  detail: 'full', id, botId, botName: botId, title, state: 'working', version: 1, urgent: false, dueAt: null, projectKey: null, owner: { kind: 'operator', id: 'env', label: 'You' }, mine: true,
  assignee: { kind: 'bot', id: botId, name: botId }, chat: null, thread: null, event: null, issue: null, pullRequest: null, workers: [], evidence: [], destinations: [], wait: null, decision: null,
  dependencies: [], undelivered: null, createdAt: AT, updatedAt: AT, ...over,
});
const step = (id: string, botId: string): ManagedBotWaitingEffect => ({
  effect: { id, jobId: 'mbj_1', botId, hostId: 'env', action: 'github.comment', resource: 'acme/site#12', args: '{}', revision: null, status: 'waiting', code: null, digest: 'd', createdAt: AT, expiresAt: '2027-12-31T12:00:00.000Z' },
  hostLabel: 'Desk', projectKey: null, principal: { kind: 'operator', id: 'env', label: 'You' }, source: 'dashboard', chain: [{ jobId: 'mbj_1', botId, botName: botId }], chatId: null, tool: null, grant: null,
});
const chat = (id: string, botId: string, title: string): ManagedBotChatView => ({ id, botId, kind: 'side', title, projectKey: null, runtime: RUNTIME, mine: true, closedAt: null, unread: 0, lastMessageAt: AT, adoptedConversation: null, session: null, revision: 1 });
const room = (id: string, name: string, over: Partial<ManagedBotRoomSummary> = {}): ManagedBotRoomSummary => ({ id, hostId: 'env', hostLabel: 'Desk', name, projectKey: null, isClosed: false, role: 'owner', lastPostAt: null, postCount: 0, ...over });

const SHIP = 'folder-shipping';
const place = (key: ManagedBotPlaceKey, folder: string | null = null) => ({ key, folder, icon: null });
const layoutWith = (over: Partial<ManagedBotLayout> = {}): ManagedBotLayout => ({
  folders: [{ id: SHIP, name: 'Shipping', icon: null, isFolded: true }],
  places: [place(`folder:${SHIP}`), place('bot:mb_ops', SHIP), place('bot:mb_ci', SHIP), place('bot:mb_docs'), place('client:odc_gpt'), place('room:env/r1')],
  pins: [], ...over,
});

let bots: BotDirectoryEntry[];
let items: ManagedBotItem[];
let waiting: ManagedBotWaitingEffect[];
let receipts: object[];
let chats: ManagedBotChatView[];
let rooms: ManagedBotRoomSummary[];
let unreachable: string[];
let saved: ManagedBotLayoutView;
let refusal: number | null;
/** The team member fence refuses every route of the bots. */
let isTeammate: boolean;
let isDown: boolean;
/** While it is set, the list of bots answers only when the test says so. */
let held: Promise<void> | null;
/** The layout another screen saves just before the next change gets here. */
let other: ManagedBotLayout | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input), 'http://localhost');
  if (pathname === '/api/managed-bots' && held) await held;
  if (isDown) throw new TypeError('Failed to fetch');
  if (isTeammate && pathname.startsWith('/api/managed-bots')) return json({ error: "A teammate's access reaches only the shared-project routes", code: 'team-route-not-shared' }, 403);
  if (refusal !== null && pathname.startsWith('/api/managed-bots')) return json({ error: 'You may not do this.', code: 'not-allowed' }, refusal);
  if (pathname === '/api/managed-bots/layout') {
    if (init?.method !== 'POST') return json(saved);
    const body = JSON.parse(String(init.body)) as { layout: ManagedBotLayout; revision: number };
    if (other) { saved = { layout: other, revision: saved.revision + 1 }; other = null; }
    if (body.revision !== saved.revision) return json({ error: 'stale', code: 'stale-revision', ...saved }, 409);
    expect(parseManagedBotLayout(body.layout)).toEqual(body.layout);
    saved = { layout: body.layout, revision: saved.revision + 1 };
    return json({ ...saved, replayed: false });
  }
  switch (pathname) {
    case '/api/managed-bots': return json({ bots, mayManage: true });
    case '/api/managed-bots/chats': return json({ chats });
    case '/api/managed-bots/items': return json({ items });
    case '/api/managed-bots/rooms': return json({ rooms, unreachable, mayCreate: true });
    case '/api/managed-bots/work': return json({ work: [] });
    case '/api/managed-bots/authority': return json({ bots: [], waiting, grants: [], receipts, mayAdminister: true });
    default: return json({ error: `no route ${pathname}` }, 404);
  }
}

let client: QueryClient;
function show(address = '/bots', page = <p>The page</p>) {
  cleanup();
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider>{address.startsWith('/bots') && page.type === BotsPage ? page : <NavigationManagedBotSurfaces>{page}</NavigationManagedBotSurfaces>}</DialogProvider></QueryClientProvider>);
}
const poll = () => act(async () => { await client.refetchQueries(); });
/** One poll of the list, with a look at the page while the answer is on its way. */
async function slowPoll(look: () => void) {
  let answer = () => {};
  held = new Promise<void>((resolve) => { answer = resolve; });
  let read: Promise<void> | undefined;
  await act(async () => { read = client.refetchQueries({ queryKey: ['managed-bots'] }); await Promise.resolve(); });
  await waitFor(() => expect(client.isFetching({ queryKey: ['managed-bots'] })).toBe(1));
  look();
  await act(async () => { answer(); held = null; await read; });
}
const nav = () => screen.getByRole('navigation', { name: 'Bots, rooms and folders' });
const all = () => within(nav()).getByRole('list', { name: 'All' });
const rowsIn = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>('[data-bot-row]')].map((row) => row.querySelector('.truncate')?.textContent);
const row = (name: string, list = all()) => [...list.querySelectorAll<HTMLElement>('[data-bot-row]')].find((entry) => entry.querySelector('.truncate')?.textContent === name)!;
const choose = (name: string, action: string, list = all()) => {
  fireEvent.click(within(list).getByRole('button', { name: `Actions for ${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: action }));
};

beforeEach(() => {
  bots = [bot('mb_ops', 'Ops'), bot('mb_ci', 'CI Doctor'), bot('mb_docs', 'Docs', { hostId: 'laptop', hostLabel: 'Laptop', availability: 'unavailable' }), { kind: 'connected', id: 'odc_gpt', name: 'ChatGPT', product: null, level: 'read', lastUsedAt: null }];
  items = [];
  waiting = [];
  receipts = [];
  chats = [chat('ops-a', 'mb_ops', 'Check the changelog')];
  rooms = [room('r1', 'Launch room')];
  unreachable = [];
  saved = { layout: layoutWith(), revision: 1 };
  refusal = null;
  isTeammate = false;
  isDown = false;
  held = null;
  other = null;
  vi.stubGlobal('fetch', vi.fn(server));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the Add menu', () => {
  it.each([['Create a bot', '/bots?view=create'], ['New room', '/bots?view=new-room']])('opens “%s” again after Cancel, and leaves an open form alone', async (entry, address) => {
    show('/bots', <BotsPage />);
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    const choose = () => {
      fireEvent.click(within(nav()).getByRole('button', { name: 'Add' }));
      fireEvent.click(screen.getByRole('menuitem', { name: entry }));
    };
    choose();
    fireEvent.click(within(await screen.findByRole('form', { name: entry })).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: entry })).toBeNull();
    choose();
    const form = await screen.findByRole('form', { name: entry });
    choose();
    expect(screen.getByRole('form', { name: entry })).toBe(form);
    expect(`${window.location.pathname}${window.location.search}`).toBe(address);
  });

  it('leads to “Connect a bot” again when it is there already', async () => {
    show('/bots?view=connect', <BotsPage />);
    const heading = await screen.findByRole('heading', { name: 'Connect a bot to this machine' });
    await waitFor(() => expect(heading).toHaveFocus());
    fireEvent.click(within(nav()).getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connect a bot' }));
    await waitFor(() => expect(heading).toHaveFocus());
  });
});

describe('the order and the pins', () => {
  it('shows folders, bots, clients and rooms in the saved order, with what has no place at the end', async () => {
    bots.push(bot('mb_new', 'Newcomer'));
    show();
    await waitFor(() => expect(rowsIn(all())).toEqual(['Shipping', 'Docs', 'ChatGPT', 'Launch room', 'Newcomer']));
    expect(row('Docs')).toHaveTextContent('offline');
    expect(row('Shipping')).toHaveAttribute('aria-expanded', 'false');
  });

  it('moves a row with the keyboard, keeps the focus on it, and has the order and the pins again after a reload', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    row('Docs').focus();
    fireEvent.keyDown(row('Docs'), { key: 'ArrowDown', altKey: true });
    expect(rowsIn(all())).toEqual(['Shipping', 'ChatGPT', 'Docs', 'Launch room']);
    await waitFor(() => expect(row('Docs')).toHaveFocus());
    expect(screen.getByTestId('bots-navigation-said')).toHaveTextContent('Docs is number 3 of 4 now.');
    choose('ChatGPT', 'Pin');
    choose('Docs', 'Pin');
    const pinned = () => within(nav()).getByRole('list', { name: 'Pinned' });
    row('Docs', pinned()).focus();
    fireEvent.keyDown(row('Docs', pinned()), { key: 'ArrowUp', altKey: true });
    await waitFor(() => expect(saved.layout.pins).toEqual(['bot:mb_docs', 'client:odc_gpt']));
    show();
    await waitFor(() => expect(rowsIn(all())).toEqual(['Shipping', 'ChatGPT', 'Docs', 'Launch room']));
    expect(rowsIn(pinned())).toEqual(['Docs', 'ChatGPT']);
  });

  it('puts a bot into a folder by dragging it there, and beside another row', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' };
    const box = (name: string) => row(name).closest<HTMLElement>('[draggable]')!;
    vi.spyOn(box('Shipping'), 'getBoundingClientRect').mockReturnValue({ top: 0, height: 40 } as DOMRect);
    fireEvent.dragStart(box('Docs'), { dataTransfer });
    /** happy-dom gives a drag event no place on the screen. */
    const dropAt = (name: string, clientY: number) => {
      for (const make of [createEvent.dragOver, createEvent.drop]) {
        const event = make(box(name), { dataTransfer });
        Object.defineProperty(event, 'clientY', { value: clientY });
        fireEvent(box(name), event);
      }
    };
    dropAt('Shipping', 20);
    await waitFor(() => expect(saved.layout.places.find(({ key }) => key === 'bot:mb_docs')?.folder).toBe(SHIP));
    expect(rowsIn(all())).toEqual(['Shipping', 'ChatGPT', 'Launch room']);
    fireEvent.dragStart(box('Launch room'), { dataTransfer });
    dropAt('Shipping', 2);
    await waitFor(() => expect(rowsIn(all())).toEqual(['Launch room', 'Shipping', 'ChatGPT']));
  });

  it('makes a change again on the layout another screen saved meanwhile', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    other = layoutWith({ pins: ['bot:mb_ops'] });
    choose('Docs', 'Pin');
    await waitFor(() => expect(saved.layout.pins).toEqual(['bot:mb_ops', 'bot:mb_docs']));
    expect(rowsIn(within(nav()).getByRole('list', { name: 'Pinned' }))).toEqual(['Ops', 'Docs']);
  });

  it('takes a change back and says so when it was not saved', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    isDown = true;
    choose('Docs', 'Pin');
    expect(await within(nav()).findByRole('alert')).toHaveTextContent('This was not saved.');
    expect(within(nav()).queryByRole('list', { name: 'Pinned' })).toBeNull();
  });

  it('gives a row the emoji the person types, and refuses text', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    choose('Docs', 'Change the icon');
    const field = screen.getByRole('textbox', { name: 'Or one emoji' });
    fireEvent.change(field, { target: { value: 'ab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use the emoji' }));
    expect(within(screen.getByRole('form', { name: 'Icon of Docs' })).getByRole('alert')).toHaveTextContent('exactly one emoji');
    fireEvent.change(field, { target: { value: '📖' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use the emoji' }));
    await waitFor(() => expect(row('Docs')).toHaveTextContent('📖'));
  });
});

describe('what waits for the person', () => {
  beforeEach(() => {
    waiting = [step('mbe_1', 'mb_ops')];
    items = [
      item('i1', 'mb_ops', 'Publish the notes', { state: 'needs-you', decision: { kind: 'consent', id: 'mbe_1', action: 'github.comment', expiresAt: AT, yours: true } }),
      item('i2', 'mb_ci', 'Run the tests', { state: 'needs-you', decision: { kind: 'question', id: 'q1', title: 'Run the slow ones too?', context: '', choices: [], recommended: null, allowFreeAnswer: true, yours: true } }),
      item('i3', 'mb_ci', 'Not mine', { state: 'needs-you', decision: { kind: 'question', id: 'q2', title: 'Else?', context: '', choices: [], recommended: null, allowFreeAnswer: true, yours: false } }),
    ];
  });

  it('counts each decision once at a folded folder, also when its bot is pinned, and opens one without unfolding', async () => {
    saved = { layout: layoutWith({ pins: ['bot:mb_ops'] }), revision: 1 };
    show();
    await waitFor(() => expect(row('Shipping')).toBeInTheDocument());
    const folderCount = await within(all()).findByRole('button', { name: '2 requests need you in Shipping' });
    expect(within(all()).getAllByTestId('bot-place-count')).toHaveLength(1);
    expect(within(within(nav()).getByRole('list', { name: 'Pinned' })).getByRole('button', { name: '1 request needs you in Ops' })).toBeInTheDocument();
    fireEvent.click(folderCount);
    const review = screen.getByRole('list', { name: 'Needs you in Shipping' });
    expect(within(review).getAllByRole('button')).toHaveLength(2);
    expect(row('Shipping')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(review).getByRole('button', { name: /Approval: github.comment/ }));
    expect(window.location.search).toBe('?view=approvals&step=mbe_1');
    fireEvent.click(within(review).getByRole('button', { name: /Question: Run the slow ones too/ }));
    expect(window.location.search).toBe('?view=items&item=i2');
    expect(row('Shipping')).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens exactly the step, and says what became of it when it does not wait any more', async () => {
    waiting = [step('mbe_0', 'mb_ci'), step('mbe_1', 'mb_ops')];
    show('/bots?view=approvals&step=mbe_1', <BotsPage />);
    await waitFor(() => expect(document.activeElement).toHaveAttribute('data-step', 'mbe_1'));
    waiting = [];
    receipts = [{ seq: 9, at: AT, botId: 'mb_ops', jobId: 'mbj_1', effectId: 'mbe_1', kind: 'authorization', outcome: 'denied', code: null, principal: { kind: 'operator', id: 'env', label: 'You' }, action: 'github.comment' }];
    await poll();
    expect(await screen.findByTestId('managed-bot-step-outcome')).toHaveTextContent('This step does not wait for you any more. You denied github.comment');
  });
});

describe('finding work', () => {
  it('finds a job in a folded folder and opens exactly that one', async () => {
    items = [item('i1', 'mb_ops', 'Publish the notes'), item('i2', 'mb_ci', 'Fix the flaky login test')];
    show('/bots', <BotsPage />);
    await waitFor(() => expect(row('Shipping')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search bots and jobs' }), { target: { value: 'login flaky' } });
    const found = within(nav()).getByRole('list', { name: 'Found' });
    expect(within(found).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(found).getByRole('button', { name: /Fix the flaky login test/ }));
    expect(window.location.search).toBe('?view=items&item=i2');
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Details of Fix the flaky login test'));
    expect(document.activeElement).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Details of Publish the notes' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search bots and jobs' }), { target: { value: 'changelog' } });
    fireEvent.click(within(nav()).getByRole('button', { name: /Check the changelog/ }));
    expect(window.location.search).toBe('?bot=mb_ops&chat=ops-a');
  });

  it('deletes only the folder: its bots stay in its place, with their chats', async () => {
    show();
    await waitFor(() => expect(row('Shipping')).toBeInTheDocument());
    choose('Shipping', 'Delete the folder');
    await waitFor(() => expect(saved.layout.folders).toEqual([]));
    expect(rowsIn(all())).toEqual(['Ops', 'CI Doctor', 'Docs', 'ChatGPT', 'Launch room']);
    await poll();
    expect(client.getQueryData(MANAGED_BOT_CHATS_QUERY_KEY)).toEqual(chats);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([path]) => path)).toEqual(['/api/managed-bots/layout']);
  });

  it('makes a folder and moves a bot into it with the menus', async () => {
    saved = { layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 0 };
    show();
    await waitFor(() => expect(row('Ops')).toBeInTheDocument());
    fireEvent.click(within(nav()).getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New folder' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of the folder' }), { target: { value: 'Night shift' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    choose('Ops', 'Move to Night shift');
    await waitFor(() => expect(saved.layout.places.find(({ key }) => key === 'bot:mb_ops')?.folder).toBe(saved.layout.folders[0]!.id));
    expect(rowsIn(within(all()).getByRole('list', { name: 'Night shift' }))).toEqual(['Ops']);
  });
});

describe('access', () => {
  it('takes away a bot the server does not list any more, with its chats and what was read about it', async () => {
    saved = { layout: layoutWith({ folders: [{ id: SHIP, name: 'Shipping', icon: null, isFolded: false }] }), revision: 1 };
    show('/bots?bot=mb_ops');
    await waitFor(() => expect(row('Ops')).toBeInTheDocument());
    expect(screen.getByText('The page')).toBeInTheDocument();
    client.setQueryData([...MANAGED_BOT_CHATS_QUERY_KEY, 'ops-a'], { secret: 'text' });
    client.setQueryData(['managed-bot-memory', 'mb_ops'], { secret: 'text' });
    client.setQueryData(['managed-bot-memory', 'mb_ci'], { stays: true });
    bots = bots.filter(({ id }) => id !== 'mb_ops');
    chats = [];
    await act(async () => { await client.refetchQueries({ queryKey: ['managed-bots'] }); });
    await waitFor(() => expect(row('Ops')).toBeUndefined());
    expect(client.getQueryData([...MANAGED_BOT_CHATS_QUERY_KEY, 'ops-a'])).toBeUndefined();
    expect(client.getQueryData(['managed-bot-memory', 'mb_ops'])).toBeUndefined();
    expect(client.getQueryData(['managed-bot-memory', 'mb_ci'])).toEqual({ stays: true });
    expect(client.getQueryData(MANAGED_BOT_CHATS_QUERY_KEY)).toEqual([]);
    expect(await screen.findByRole('heading', { name: 'This bot is not here' })).toHaveFocus();
    expect(screen.queryByText('The page')).toBeNull();
  });

  it.each([401, 403])('shows no row and keeps nothing it read when the server answers %i', async (status) => {
    show('/bots?bot=mb_ops');
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    client.setQueryData(['managed-bot-memory', 'mb_ops'], { secret: 'text' });
    refusal = status;
    await act(async () => { await client.refetchQueries({ queryKey: ['managed-bots'] }); });
    expect(await screen.findByRole('heading', { name: 'You cannot see the bots here' })).toBeInTheDocument();
    expect(nav().querySelectorAll('[data-bot-row]')).toHaveLength(0);
    expect(screen.queryByText('The page')).toBeNull();
    expect(client.getQueryData(['managed-bot-memory', 'mb_ops'])).toBeUndefined();
    expect(client.getQueryData(['managed-bots'])).toBeUndefined();
  });

  it('keeps the notice about a missing bot, and the keyboard, while the list is read again', async () => {
    show('/bots?bot=mb_gone');
    const heading = await screen.findByRole('heading', { name: 'This bot is not here' });
    const search = screen.getByRole('searchbox', { name: 'Search bots and jobs' });
    search.focus();
    const isStill = () => {
      expect(screen.getByRole('heading', { name: 'This bot is not here' })).toBe(heading);
      expect(screen.queryByText('The page')).toBeNull();
      expect(search).toHaveFocus();
    };
    for (let count = 0; count < 2; count += 1) {
      await slowPoll(isStill);
      isStill();
    }
    bots.push(bot('mb_gone', 'Back again'));
    await slowPoll(isStill);
    expect(await screen.findByText('The page')).toBeInTheDocument();
  });

  it('waits for the next list before it says that a bot is missing, so one that was just made opens', async () => {
    show('/bots');
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    bots.push(bot('mb_new', 'Newcomer'));
    await slowPoll(() => {
      act(() => goToBots({ bot: 'mb_new' }));
      expect(screen.getByText('The page')).toBeInTheDocument();
      expect(screen.queryByTestId('bots-missing')).toBeNull();
    });
    expect(screen.getByText('The page')).toBeInTheDocument();
  });

  it.each([401, 403])('keeps the refusal %i, and the keyboard, until a read succeeds', async (status) => {
    show('/bots?bot=mb_ops');
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    refusal = status;
    await poll();
    const heading = await screen.findByRole('heading', { name: 'You cannot see the bots here' });
    const again = screen.getByRole('button', { name: 'Try again' });
    again.focus();
    const isStill = () => {
      expect(screen.getByRole('heading', { name: 'You cannot see the bots here' })).toBe(heading);
      expect(screen.getByRole('alert')).toHaveTextContent('You may not do this.');
      expect(screen.queryByText('The page')).toBeNull();
      expect(screen.queryByText('Loading your bots…')).toBeNull();
      expect(again).toHaveFocus();
    };
    await slowPoll(isStill);
    isStill();
    isDown = true;
    await slowPoll(isStill);
    isStill();
    isDown = false;
    refusal = null;
    await slowPoll(isStill);
    expect(await screen.findByText('The page')).toBeInTheDocument();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
  });

  it.each(['/bots?bot=mb_ops', '/m/bots?bot=mb_ops'])('tells a teammate at %s in one sentence that they have no access (PAN-8446)', async (address) => {
    isTeammate = true;
    show(address);
    expect((await screen.findByRole('alert')).textContent).toBe(NO_ACCESS);
    expect(document.body.textContent).not.toContain('shared-project routes');
  });

  it('removes the work, the session and the rules that were read about a lost bot', async () => {
    chats = [{ ...chat('ops-a', 'mb_ops', 'Check the changelog'), session: 'conv-ops' }];
    show('/bots');
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    const read = [['managed-bot-work', { bot: 'mb_ops' }], ['managed-bot-work', { id: 'mbw_1' }], ['managed-bot-session', 'conv-ops'], ['managed-bot-rules', 'mbr_1'], ['managed-bot-routes', 'chat', 'ops-a']];
    for (const key of read) client.setQueryData(key, { secret: 'text' });
    bots = bots.filter(({ id }) => id !== 'mb_ops');
    await act(async () => { await client.refetchQueries({ queryKey: ['managed-bots'] }); });
    await waitFor(() => expect(read.map((key) => client.getQueryData(key))).toEqual(read.map(() => undefined)));
  });

  it('keeps the rows, and says that they may be old, when Overdeck does not answer', async () => {
    show();
    await waitFor(() => expect(row('Docs')).toBeInTheDocument());
    isDown = true;
    await poll();
    await waitFor(() => expect(nav()).toHaveTextContent('This list may be old.'));
    expect(rowsIn(all())).toEqual(['Shipping', 'Docs', 'ChatGPT', 'Launch room']);
  });

  it('keeps the place of a room whose computer is away', async () => {
    rooms = [room('r1', 'Launch room'), room('r2', 'Away room', { hostId: 'laptop', hostLabel: 'Laptop', role: 'member' })];
    saved = { layout: layoutWith({ places: [place('room:laptop/r2'), ...layoutWith().places] }), revision: 1 };
    show();
    await waitFor(() => expect(rowsIn(all())[0]).toBe('Away room'));
    client.setQueryData(['managed-bot-rooms', 'r2'], { stays: true });
    rooms = rooms.slice(0, 1);
    unreachable = ['Laptop'];
    await act(async () => { await client.refetchQueries({ queryKey: ['managed-bot-rooms'], exact: true }); });
    await waitFor(() => expect(nav()).toHaveTextContent('Cannot be reached now, so its rooms are missing: Laptop.'));
    choose('Docs', 'Pin');
    await waitFor(() => expect(saved.layout.pins).toEqual(['bot:mb_docs']));
    expect(saved.layout.places[0]!.key).toBe('room:laptop/r2');
    expect(client.getQueryData(['managed-bot-rooms', 'r2'])).toEqual({ stays: true });
  });

  it('opens a link that names the computer, and no other bot for one that is not there', async () => {
    show('/bots?bot=laptop/mb_docs');
    await waitFor(() => expect(row('Docs')).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByText('The page')).toBeInTheDocument();
    show('/bots?bot=mb_docs&host=env');
    expect(await screen.findByRole('heading', { name: 'This bot is not here' })).toBeInTheDocument();
  });
});
