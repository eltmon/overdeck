/** PAN-8195 WI-3: the Telegram and Discord bots of the operator, against a small in-memory server. All names are made up. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotChatView, ManagedBotEntry, ManagedBotMessengerView, ManagedBotRouteDeliveryView, ManagedBotRouteView } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import type { MachineFacts } from '../botModel';
import { BotConnectDialog } from '../BotConnectDialog';
import { useBotsFlowStore } from '../botsFlowStore';
import { ManagedBotChatThread } from '../chats-thread';
import { ConnectionsManagedBotRoutes } from '../routes-connections';

const AT = '2026-12-31T12:00:00.000Z';
const TOKEN = 'a-made-up-token';
const OPS = {
  kind: 'managed', id: 'mb_ops', qualifiedId: 'env/mb_ops', ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
  runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['site'], skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0,
} as ManagedBotEntry;
const TELEGRAM: ManagedBotMessengerView = {
  provider: 'telegram', installationId: '42', username: '@helper_bot', name: 'Helper', link: 'https://t.me/helper_bot', checks: [{ label: 'Read direct messages and answer them', isOk: true, hint: null }],
  binding: null, state: 'active', version: 1, health: 'receiving', hostLabel: 'Desk', owner: null, people: [], places: [], roles: [], lastReceivedAt: null, skipped: 0, connectedAt: AT,
};
const DISCORD: ManagedBotMessengerView = {
  ...TELEGRAM, provider: 'discord', installationId: '900000000000000001', username: '@lab', name: 'Lab helper', link: 'https://discord.com/oauth2/authorize?client_id=1',
  owner: { id: '1', label: 'Ada' }, places: [{ id: 's', label: 'Lab' }, { id: 's/c', label: '#general (Lab)' }], roles: [{ id: 'role:s:r', label: '@Team (Lab)' }],
};

let messengers: ManagedBotMessengerView[];
let routes: ManagedBotRouteView[];
let deliveries: ManagedBotRouteDeliveryView[];
let webhook: { host: string; pending: number } | null;
let posts: { path: string; body: any }[];
let refusal: { status: number; body: object } | null;
let down: boolean;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const keyOf = ({ provider, installationId }: ManagedBotMessengerView) => `${provider}:${installationId}`;

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const pathname = decodeURIComponent(new URL(String(input), 'http://localhost').pathname);
  if ((init?.method ?? 'GET') === 'GET') {
    if (pathname === '/api/managed-bots') return json({ bots: [OPS], mayManage: true });
    if (pathname === '/api/managed-bots/messengers') return json({ messengers });
    if (pathname === '/api/managed-bots/routes') {
      const connections = messengers.map(({ provider, installationId, name, username, owner, people, roles }) => ({ provider, installationId, label: name, postsAs: username, people: [...(owner ? [owner] : []), ...people, ...roles] }));
      return json({ routes, connections, connectionsUnread: false });
    }
    if (pathname === '/api/managed-bots/chats/mbc_1/deliveries') return json({ deliveries });
    if (pathname === '/api/managed-bots/chats/mbc_1') return json({ chat: CHAT, messages: [], hasMore: false, members: [] });
    return json({ error: 'Not found' }, 404);
  }
  const body = JSON.parse(String(init?.body));
  posts.push({ path: pathname, body });
  if (refusal) return json(refusal.body, refusal.status);
  const identity = body.provider === 'discord' ? DISCORD : TELEGRAM;
  if (pathname === '/api/managed-bots/messengers/check') return json({ ...identity, webhook, isConnected: messengers.some((known) => keyOf(known) === keyOf(identity)), hostLabel: 'Desk' });
  if (pathname === '/api/managed-bots/messengers') {
    const made = { ...identity, version: (body.version ?? 0) + 1 };
    messengers = [...messengers.filter((known) => keyOf(known) !== keyOf(made)), made];
    return json({ messenger: made, replayed: false }, 201);
  }
  const messenger = messengers.find((known) => pathname.includes(`/${keyOf(known)}/`))!;
  if (pathname.endsWith('/code')) return json({ code: 'c0de', link: messenger.provider === 'telegram' ? 'https://t.me/helper_bot?start=c0de' : 'https://discord.com/users/1', expiresAt: AT }, 201);
  if (pathname.endsWith('/test')) return json({ test: { sentTo: messenger.owner!.label, as: keyOf(messenger), from: 'Desk' } });
  if (body.version !== messenger.version) return json({ error: 'Somebody changed this since you opened it. Look at it again.', code: 'stale-version' }, 409);
  if (body.action === 'disconnect') {
    messengers = messengers.filter((known) => known !== messenger);
    routes = [];
  } else messengers = messengers.map((known) => (known === messenger ? { ...known, version: 2, people: known.people.filter(({ id }) => id !== body.person) } : known));
  return json({ messenger, replayed: false });
}

const CHAT = { id: 'mbc_1', botId: 'mb_ops', kind: 'side', title: 'From Telegram', projectKey: null, mine: false, unread: 0, closedAt: null, revision: 1 } as unknown as ManagedBotChatView;
const routeOf = (messenger: ManagedBotMessengerView): ManagedBotRouteView => ({
  id: 'mbrt_1', botId: 'mb_ops', hostId: 'env', provider: messenger.provider, installationId: messenger.installationId, state: 'active', version: 1, createdAt: AT, updatedAt: AT, places: [{ id: 's/c', label: '#general (Lab)' }], anywhere: false, projectKey: 'site', identity: null,
  botName: 'Ops', botHandle: 'ops', botStatus: 'active', hostLabel: 'Desk', connection: null, example: '@lab @ops hi', requesters: [{ id: 'role:s:r', label: '@Team (Lab)', grantId: 'mbg_1' }],
} as unknown as ManagedBotRouteView);

let client: QueryClient;
function show(address: string, ui = <ConnectionsManagedBotRoutes />) {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const facts = async () => (await screen.findByTestId('bot-messenger-facts')).textContent;
const giveToken = async () => fireEvent.change(await screen.findByLabelText('Token'), { target: { value: TOKEN } });

beforeEach(() => {
  [messengers, routes, deliveries, webhook, posts, refusal, down] = [[], [], [], null, [], null, false];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('manage.ac1', () => {
  it('says that approval stays with the operator when people get only the right to ask', async () => {
    messengers = [DISCORD];
    routes = [routeOf(DISCORD)];
    show(`/bots?view=accounts&messenger=${keyOf(DISCORD)}`);
    await waitFor(async () => expect(await facts()).toContain('Ops: Messages without a bot name in #general (Lab), and nothing else. Can be asked by @Team (Lab).'));
    const text = await facts();
    for (const part of ['ThereLab helper (@lab)', 'ReceivesDesk', 'YouLinked as Ada', 'Can writeNobody but you', 'ApprovesOnly you, in Overdeck. The people there can ask and read answers, and that is all.', 'a group is told only that one waits']) expect(text).toContain(part);
  });

  it('revokes after a question, and nothing of the bot is left on the page', async () => {
    messengers = [DISCORD];
    routes = [routeOf(DISCORD)];
    show(`/bots?view=accounts&messenger=${keyOf(DISCORD)}`);
    await click('Disconnect Lab helper in Discord');
    const question = await screen.findByRole('alertdialog');
    expect(question.textContent).toContain('receives nothing from it any more, and what waits to be sent is not sent');
    fireEvent.click(within(question).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(posts).toEqual([]);
    await click('Disconnect Lab helper in Discord');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByTestId('bot-messenger-facts')).toBeNull());
    expect(posts).toEqual([{ path: `/api/managed-bots/messengers/${keyOf(DISCORD)}/change`, body: { action: 'disconnect', version: 1, operationId: expect.any(String) } }]);
    expect(screen.getByRole('status').textContent).toContain('Its token was deleted here. To make it useless everywhere, reset it in the Discord Developer Portal.');
    await click('Back to Connected accounts');
    await screen.findByTestId('bot-messengers');
    expect(screen.queryByTestId('bot-messenger-row')).toBeNull();
    expect(screen.queryByTestId('bot-route')).toBeNull();
  });

  it('takes one person off the list, and says what a role still allows', async () => {
    messengers = [{ ...DISCORD, people: [{ id: '2', label: 'Bob' }] }];
    show(`/bots?view=accounts&messenger=${keyOf(DISCORD)}`);
    await click('Take Bob off the list');
    const question = await screen.findByRole('alertdialog');
    expect(question.textContent).toContain('Somebody who has a role that a bot was given to can still ask that bot.');
    fireEvent.click(within(question).getByRole('button', { name: 'Take off' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Take Bob off the list' })).toBeNull());
    expect(posts[0]!.body).toMatchObject({ action: 'remove-person', person: '2', version: 1 });
  });
});

describe('manage.ac2', () => {
  it('shows in the chat that a file was too large and went nowhere else, without where it is stored', async () => {
    deliveries = [
      { id: 'd2', what: 'file', state: 'failed', reason: 'The service takes no file of this size. It went nowhere else. You find it in the chat.', asker: 'Ada', place: '#general (Lab)', at: AT, nextAt: null, chat: 'mbc_1' },
      { id: 'd1', what: 'answer', state: 'delivered', reason: null, asker: 'Ada', place: '#general (Lab)', at: AT, nextAt: null, chat: 'mbc_1' },
    ];
    show('/bots?bot=mb_ops&chat=mbc_1', <ManagedBotChatThread bot={OPS} chatId="mbc_1" isHome={false} visible focus={null} draft={{ text: '', files: [], project: '', operationId: 'x' }} sending={false} error={null} onDraft={() => undefined} onSend={() => undefined} onBack={null} />);
    const rows = await screen.findAllByTestId('bot-chat-delivery');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('File to #general (Lab): could not be sent. The service takes no file of this size. It went nowhere else.');
    expect(document.body.textContent).not.toMatch(/\/home\/|chat-files|\.overdeck/);
  });
});

describe('the setup', () => {
  it('shows whose token it is before anything changes, and lets another program go only after a yes', async () => {
    webhook = { host: 'bots.example.com', pending: 3 };
    show('/bots?view=accounts');
    await click('Connect a chat app');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Service' })));
    await giveToken();
    await click('Check the token');
    const found = await screen.findByRole('group', { name: 'Whose token this is' });
    for (const part of ['Nothing was changed yet', 'Helper (@helper_bot) in Telegram', 'OK: Read direct messages', 'Desk receives its messages', 'only you approve', 'sends the messages of this bot to bots.example.com now']) expect(found.textContent).toContain(part);
    await click('Connect');
    expect((await screen.findByRole('alert')).textContent).toContain('bots.example.com');
    expect(posts.map(({ path }) => path)).toEqual(['/api/managed-bots/messengers/check']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Stop sending them to bots.example.com' }));
    await click('Connect');
    expect(await facts()).toContain('YouNot linked yet');
    expect(posts[1]!.body).toEqual({ provider: 'telegram', token: TOKEN, installationId: '42', replaceWebhook: 'bots.example.com', version: null, operationId: expect.any(String) });
    expect(window.location.search).toBe('?view=accounts&messenger=telegram%3A42');
    expect(JSON.stringify(client.getQueryCache().getAll().map(({ state }) => state.data)) + window.location.href + document.body.innerHTML).not.toContain(TOKEN);
  });

  it('moves the keyboard to the result also when the browser draws before the result is there', async () => {
    show('/bots?view=accounts&messenger=new');
    await giveToken();
    vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => { draw(0); return 0; });
    await click('Check the token');
    const found = await screen.findByRole('group', { name: 'Whose token this is' });
    await waitFor(() => expect(document.activeElement).toBe(found));
  });

  it('keeps the operation when an answer got lost, and begins a new one for another token', async () => {
    show('/bots?view=accounts&messenger=new');
    await giveToken();
    await click('Check the token');
    await screen.findByTestId('bot-messenger-check');
    down = true;
    await click('Connect');
    await screen.findByRole('alert');
    down = false;
    refusal = { status: 503, body: { error: 'Telegram could not be reached. Try again.', code: 'service-offline' } };
    await click('Connect');
    await waitFor(() => expect(posts).toHaveLength(2));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement).disabled).toBe(false));
    await click('Connect');
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]!.body.operationId).toBe(posts[1]!.body.operationId);
    fireEvent.change(screen.getByLabelText('Token'), { target: { value: 'another' } });
    expect(screen.queryByTestId('bot-messenger-check')).toBeNull();
  });

  it('links the operator, sends the test only to them, and hides a link that was used', async () => {
    messengers = [TELEGRAM];
    show(`/bots?view=accounts&messenger=${keyOf(TELEGRAM)}`);
    expect((await screen.findByRole('button', { name: 'Send me a test' }) as HTMLButtonElement).disabled).toBe(true);
    await click('Link my account');
    const box = await screen.findByRole('group', { name: 'Link for you' });
    expect(box.textContent).toContain('https://t.me/helper_bot?start=c0de');
    expect(document.activeElement).toBe(box);
    messengers = [{ ...TELEGRAM, owner: { id: '7', label: 'Ada' } }];
    await act(async () => { await client.refetchQueries(); });
    await waitFor(() => expect(screen.queryByTestId('bot-messenger-code')).toBeNull());
    await click('Send me a test');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The test was sent to Ada from Desk, and to nobody else.'));
    await click('Invite somebody');
    expect((await screen.findByRole('group', { name: 'Link for somebody else' })).textContent).toContain('It works once');
    expect(posts.map(({ body }) => body.for)).toEqual(['owner', undefined, 'person']);
  });

  it('gives a new token only to the same bot', async () => {
    messengers = [{ ...TELEGRAM, installationId: '43', health: 'token-refused' }];
    show('/bots?view=accounts&messenger=telegram:43');
    expect((await screen.findByRole('alert')).textContent).toContain('does not accept the token any more');
    await click('New token for @helper_bot');
    await giveToken();
    await click('Check the token');
    expect((await screen.findByTestId('bot-messenger-check')).textContent).toContain('This is another bot than @helper_bot.');
    expect((screen.getByRole('button', { name: 'Use this token' }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('leads to the form of a bot with this account chosen, with its channels and roles', async () => {
    messengers = [TELEGRAM, DISCORD];
    show(`/bots?view=accounts&messenger=${keyOf(DISCORD)}`);
    await click('Connect a bot to it');
    const form = await screen.findByRole('form', { name: 'Connect a bot' });
    expect((within(form).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).selectedOptions[0]!.textContent).toBe('Lab helper');
    for (const name of ['Direct messages with @lab', '#general (Lab)', '@Team (Lab)', 'Ada']) expect(await within(form).findByRole('checkbox', { name })).toBeTruthy();
  });

  it('lists the bots with what they need, and keeps them when Overdeck does not answer', async () => {
    const first = show('/bots?view=accounts');
    await screen.findByRole('button', { name: 'Connect a chat app' });
    expect(screen.queryByTestId('bot-messenger-row')).toBeNull();
    first.unmount();
    messengers = [TELEGRAM, { ...DISCORD, health: 'other-receiver' }];
    show('/bots?view=accounts');
    expect((await screen.findAllByTestId('bot-messenger-row')).map((row) => row.textContent)).toEqual([expect.stringContaining('Link your account'), expect.stringContaining('Received elsewhere')]);
    down = true;
    await act(async () => { await client.refetchQueries(); });
    expect(await screen.findByText(/This list may be old\./)).toBeTruthy();
    expect(screen.getAllByTestId('bot-messenger-row')).toHaveLength(2);
  });

  it('is named in the question before a vendor bot is connected', async () => {
    const MACHINE = { signedIn: true, relayAddon: 'yes', publicMcp: null, relay: null, manageUrl: null } as unknown as MachineFacts;
    act(() => useBotsFlowStore.setState({ dialog: { platform: 'claude', kind: 'consent' } }));
    show('/bots', <BotConnectDialog facts={MACHINE} account={null} />);
    expect((await screen.findByTestId('bot-connect-consent')).textContent).toContain('Telegram or Discord');
    act(() => useBotsFlowStore.setState({ dialog: null }));
  });
});
