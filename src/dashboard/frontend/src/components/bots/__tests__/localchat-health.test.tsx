/** PAN-8196 WI-3: the Feishu, Lark and Messages connections of the operator, against a small in-memory server. All names are made up. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotMac, ManagedBotMessengerView } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { ToApproveList } from '../../toApprove/ToApproveList';
import { BotConnectDialog } from '../BotConnectDialog';
import type { MachineFacts } from '../botModel';
import { useBotsFlowStore } from '../botsFlowStore';
import { ConnectionsManagedBotRoutes } from '../routes-connections';

const AT = '2027-01-01T12:00:00.000Z';
const APP = { id: 'cli_a1', secret: 'a-made-up-secret' };
const LARK: ManagedBotMessengerView = {
  provider: 'lark', installationId: APP.id, username: '@Helper', name: 'Helper', link: 'https://applink.larksuite.com/client/bot/open?appId=cli_a1', checks: [{ label: 'Send messages', isOk: true, hint: null }],
  binding: { account: { id: 't1', label: 'Example company' }, self: 'ou_bot' }, state: 'active', version: 1, health: 'receiving', hostLabel: 'Old desk', owner: { id: 'ou_1', label: 'Ada' }, people: [], places: [], roles: [],
  lastReceivedAt: AT, skipped: 0, connectedAt: AT,
};
const MAC: ManagedBotMessengerView = {
  ...LARK, provider: 'imessage', installationId: 'ACC1', username: 'me@example.com', name: 'Messages', link: '', hostLabel: 'Studio Mac', owner: { id: 'me@example.com', label: 'me@example.com' },
  binding: { account: { id: 'ACC1', label: 'me@example.com' }, self: 'me@example.com', mode: 'self' },
};
const keyOf = ({ provider, installationId }: ManagedBotMessengerView) => `${provider}:${installationId}`;

let messengers: ManagedBotMessengerView[];
let posts: { path: string; body: any }[];
/** The linked Macs that this computer names, because it is none. */
let macs: ManagedBotMac[] | null;
/** The account of the Mac changes after the next check. */
let isChanging: boolean;
let counter: number;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Runs on "New desk". */
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const pathname = decodeURIComponent(new URL(String(input), 'http://localhost').pathname);
  if ((init?.method ?? 'GET') === 'GET') {
    if (pathname === '/api/managed-bots') return json({ bots: [], mayManage: true });
    if (pathname === '/api/managed-bots/messengers') return json({ messengers });
    if (pathname === '/api/managed-bots/routes') return json({ routes: [], connections: [], connectionsUnread: false });
    return json({ error: 'Not found' }, 404);
  }
  const body = JSON.parse(String(init?.body));
  posts.push({ path: pathname, body });
  const base = body.provider === 'imessage' ? MAC : { ...LARK, provider: body.provider ?? 'lark' };
  if (macs && body.provider === 'imessage') return json({ error: 'Messages works only on a Mac, and this computer is none.', code: 'unsupported-host', macs }, 409);
  if (pathname.endsWith('/check')) return json({ ...base, webhook: null, isConnected: messengers.some((known) => keyOf(known) === keyOf(base)), hostLabel: 'New desk' });
  if (pathname === '/api/managed-bots/messengers') {
    if (isChanging) {
      isChanging = false;
      return json({ error: 'Messages names another account than the one you checked. Nothing was changed. Check again.', code: 'checked-other' }, 409);
    }
    const made: ManagedBotMessengerView = { ...base, owner: body.version === null ? null : base.owner, hostLabel: 'New desk', health: 'receiving', version: (body.version ?? 0) + 1, connectedAt: `2027-01-01T12:00:0${++counter}.000Z` };
    messengers = [...messengers.filter((known) => keyOf(known) !== keyOf(made)), made];
    return json({ messenger: made, replayed: false }, 201);
  }
  const messenger = messengers.find((known) => pathname.includes(`/${keyOf(known)}/`))!;
  if (pathname.endsWith('/code')) return json({ code: 'c0de', link: messenger.link || null, expiresAt: AT }, 201);
  if (pathname.endsWith('/test')) return json({ test: { sentTo: messenger.owner!.label, as: keyOf(messenger), from: messenger.hostLabel } });
  messengers = messengers.filter((known) => known !== messenger);
  return json({ messenger, replayed: false });
}

let client: QueryClient;
function show(address: string, ui = <ConnectionsManagedBotRoutes />) {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
const open = (messenger: ManagedBotMessengerView) => {
  messengers = [messenger];
  return show(`/bots?view=accounts&messenger=${keyOf(messenger)}`);
};
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const health = async () => (await screen.findByTestId('bot-localchat-health')).textContent;
const button = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;
const choose = async (provider: string) => fireEvent.change(await screen.findByRole('combobox', { name: 'Service' }), { target: { value: provider } });
const giveSecret = async () => fireEvent.change(await screen.findByLabelText('App secret'), { target: { value: APP.secret } });

beforeEach(() => {
  [messengers, posts, macs, counter, isChanging] = [[], [], null, 0, false];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('health.ac1', () => {
  it('offers to reconnect when another computer receives, and moves nothing before the operator confirms it', async () => {
    open({ ...LARK, health: 'host-missing' });
    await waitFor(async () => expect(await health()).toContain('On another computer'));
    for (const part of ['Old desk receives for it, and this is another computer. Overdeck moves nothing by itself.', 'disconnect it there first', 'Runs onOld desk']) expect(await health()).toContain(part);
    expect([button('Send me a test')!.disabled, button('New app secret for @Helper'), posts]).toEqual([true, null, []]);

    await click('Reconnect on this computer');
    expect((screen.getByLabelText('App ID') as HTMLInputElement).value).toBe(APP.id);
    expect(button('Reconnect on this computer')).toBeNull();
    await giveSecret();
    await click('Check the app');
    const found = await screen.findByRole('group', { name: 'Whose app this is' });
    for (const part of ['Nothing was changed yet', 'Company: Example company', 'Old desk received for it until now. New desk takes that over when you press the button.']) expect(found.textContent).toContain(part);
    expect([posts.map(({ path }) => path), messengers[0]!.hostLabel]).toEqual([['/api/managed-bots/messengers/check'], 'Old desk']);
    await click('Use this app');
    await waitFor(async () => expect(await health()).toContain('Runs onNew desk'));
    expect(screen.getByRole('status').textContent).toBe('New desk receives for it now.');
    expect(posts[1]!.body).toEqual({ provider: 'lark', token: `${APP.id}:${APP.secret}`, installationId: APP.id, replaceWebhook: null, version: 1, operationId: expect.any(String) });
    expect(button('Send me a test')!.disabled).toBe(false);
  });

  it('names who got the test, and the computer that sent it', async () => {
    open(LARK);
    await click('Send me a test');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The test was sent to Ada from Old desk, and to nobody else.'));
    expect(posts).toEqual([{ path: '/api/managed-bots/messengers/lark:cli_a1/test', body: { operationId: expect.any(String) } }]);
  });

  it('says in which region it runs, how it does, what it reads, and that nobody tried it live', async () => {
    const first = open(LARK);
    await waitFor(async () => expect(await health()).toContain('Lark, outside mainland China (open.larksuite.com)'));
    for (const part of ['ReceiverReceives, last message', 'AccountExample company', 'in groups only messages that mention it', 'Live checkNot verified: nobody has tried this with a real company yet.']) expect(await health()).toContain(part);
    expect(screen.queryByRole('alert')).toBeNull();
    first.unmount();
    open({ ...MAC, lastReceivedAt: null });
    await waitFor(async () => expect(await health()).toContain('Only your chat with yourself. While a code is open, Overdeck also looks for it in what you write in other chats, and keeps nothing of that.'));
    for (const part of ['iMessage, on a Mac only', 'no message yet', 'a real Mac yet']) expect(await health()).toContain(part);
    expect([button('Invite somebody'), screen.queryByText(/^3\. Use it in a group/)]).toEqual([null, null]);
    cleanup();
    open({ ...MAC, binding: { ...MAC.binding!, mode: 'separate' } });
    await waitFor(async () => expect(await health()).toContain('While a code is open, Overdeck also looks for it in new messages of other chats, and keeps nothing of them.'));
  });

  it.each([
    ['account-changed', LARK, 'Lark names another account than the one you confirmed'],
    ['permission-missing', LARK, 'The app has lost a permission in Lark'],
    ['permission-missing', MAC, 'Under Full Disk Access, switch on the app that runs Overdeck.'],
    ['token-refused', LARK, 'does not accept the app secret any more'],
    ['offline', LARK, 'Overdeck tries again by itself'],
  ] as const)('says what to do about %s', async (state, messenger, words) => {
    open({ ...messenger, health: state });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(await health()).toContain(words);
    expect(button('Reconnect on this computer')).toBeNull();
  });
});

describe('health.ac2', () => {
  it('leaves nothing of the old connection on the page, and a new one of the same account starts with nobody', async () => {
    open(LARK);
    await click('Disconnect Helper in Lark');
    const question = await screen.findByRole('alertdialog');
    for (const part of ['Messages that wait for you in To approve are deleted, and only who wrote them and when is kept.', 'what waits to be sent is not sent', 'The app secret is deleted here.']) expect(question.textContent).toContain(part);
    fireEvent.click(within(question).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByTestId('bot-localchat-health')).toBeNull());
    expect(screen.getByRole('status').textContent).toBe('Helper in Lark is disconnected. Its app secret was deleted here. To make it useless everywhere, reset it in the Lark developer console.');
    expect(posts.at(-1)!.body).toEqual({ action: 'disconnect', version: 1, operationId: expect.any(String) });
    cleanup();

    show('/bots?view=accounts&messenger=new');
    await choose('lark');
    fireEvent.change(await screen.findByLabelText('App ID'), { target: { value: APP.id } });
    await giveSecret();
    await click('Check the app');
    await screen.findByTestId('bot-messenger-check');
    await click('Connect');
    await waitFor(async () => expect(await health()).toContain('Runs onNew desk'));
    expect(posts.at(-1)!.body.version).toBeNull();
    expect(screen.getByTestId('bot-messenger-facts').textContent).toContain('YouNot linked yet');
    expect(JSON.stringify(client.getQueryCache().getAll().map(({ state }) => state.data)) + window.location.href + document.body.innerHTML).not.toContain(APP.secret);
  });

  it('shows of a message that waited only who wrote it, and that the account was disconnected', async () => {
    const decided = { id: 'm-1', kind: 'message', service: 'lark', status: 'disconnected', writerId: 'ou_2', writerName: 'Grace', placeLabel: 'Planning', text: '', arrivedAt: AT, endedAt: AT, editedText: null, reason: null };
    const feed = { entries: [], decided: [decided], othersCanWrite: true, noticeSeen: true, people: [], paused: false };
    show('/', <ToApproveList feed={feed as never} />);
    const row = await screen.findByTestId('to-approve-decided-row');
    expect(row.textContent).toMatch(/^Deleted, because you disconnected the account · .*Grace.* · Lark · Planning · /);
    expect(row.textContent).not.toContain('(no text)');
  });
});

describe('Messages', () => {
  it('asks for a yes and the account before it looks at the Mac, and links with a code to oneself', async () => {
    show('/bots?view=accounts&messenger=new');
    await choose('imessage');
    expect(screen.queryByLabelText('Token')).toBeNull();
    expect((await screen.findByRole('list', { name: 'What to allow on the Mac' })).textContent).toContain('Automation');
    const yes = screen.getByRole('checkbox', { name: 'Overdeck may read and send in Messages on this Mac' }) as HTMLInputElement;
    expect([yes.required, yes.checked]).toEqual([true, false]);
    fireEvent.click(yes);
    await click('Check this Mac');
    expect((await screen.findByRole('group', { name: 'Whose account this is' })).textContent).toContain('This Mac is signed in as:me@example.com in Messages');
    await click('Connect');
    await screen.findByRole('heading', { level: 1, name: 'me@example.com in Messages' });
    expect(posts.map(({ body }) => body.token)).toEqual(['consent:self', 'consent:self']);
    await click('Link my account');
    expect((await screen.findByRole('group', { name: 'Link for you' })).textContent).toContain('In Messages, send this to your own address, me@example.com.');
  });

  it('asks for a new check', async () => {
    isChanging = true;
    show('/bots?view=accounts&messenger=new');
    await choose('imessage');
    expect(screen.getByText(/While a code is open, it also looks for that code in new messages of other chats\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Overdeck may read/ }));
    await click('Check this Mac');
    await screen.findByTestId('bot-messenger-check');
    await click('Connect');
    expect((await screen.findByRole('alert')).textContent).toContain('names another account than the one you checked');
    expect([screen.queryByTestId('bot-messenger-check'), button('Connect')]).toEqual([null, null]);
    await click('Check this Mac');
    await screen.findByTestId('bot-messenger-check');
    await click('Connect');
    await screen.findByRole('heading', { level: 1, name: 'me@example.com in Messages' });
    expect(posts.map(({ path }) => path.replace('/api/managed-bots/messengers', ''))).toEqual(['/check', '', '/check', '']);
    expect(posts[3]!.body.installationId).toBe('ACC1');
  });

  it('names the linked Macs on another computer, and what to do when there is none', async () => {
    macs = [{ environmentId: 'e1', label: 'Studio Mac' }];
    show('/bots?view=accounts&messenger=new');
    await choose('imessage');
    fireEvent.click(screen.getByRole('radio', { name: /An account for the bot alone/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Overdeck may read/ }));
    await click('Check this Mac');
    expect((await screen.findByRole('alert')).textContent).toContain('works only on a Mac');
    expect(within(screen.getByRole('list', { name: 'Linked Macs' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Studio Mac']);
    expect(posts[0]!.body).toEqual({ provider: 'imessage', token: 'consent:separate' });
    macs = [];
    await click('Check this Mac');
    expect(await screen.findByText(/No linked computer is a Mac that answers now/)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Linked Macs' })).toBeNull();
  });
});

it('leads from the dialog of a hosted bot to the form', async () => {
  const MACHINE = { signedIn: true, relayAddon: 'yes', publicMcp: null, relay: null, manageUrl: null } as unknown as MachineFacts;
  act(() => useBotsFlowStore.setState({ dialog: { platform: 'claude', kind: 'consent' } }));
  show('/bots', <BotConnectDialog facts={MACHINE} account={null} />);
  expect((await screen.findByTestId('bot-connect-consent')).textContent).toContain('Feishu, Lark and Messages run on this computer');
  await click('Connect a chat app');
  expect(window.location.search).toBe('?view=accounts&messenger=new');
  expect(useBotsFlowStore.getState().dialog).toBeNull();
});
