/** PAN-8194 WI-4: the accounts that managed bots answer in, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotEntry, ManagedBotRouteConnection, ManagedBotRouteDeliveryView, ManagedBotRouteView } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import type { MachineFacts } from '../botModel';
import { BotConnectDialog } from '../BotConnectDialog';
import { useBotsFlowStore } from '../botsFlowStore';
import { UNREACHABLE } from '../managedBotsApi';
import { ConnectionsManagedBotRoutes, ManagedBotRoutesEntry } from '../routes-connections';

const AT = '2026-12-31T12:00:00.000Z';
const bot = (id: string, name: string, projects: string[]): ManagedBotEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects, skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0,
});
const BOTS = [bot('mb_ops', 'Ops', ['site']), bot('mb_docs', 'Docs', ['docs', 'site'])];
const ADA = { id: 'U0ADA', label: 'Ada' };
const BOB = { id: 'U0BOB', label: 'Bob' };
const SLACK: ManagedBotRouteConnection = { provider: 'slack', installationId: 'T1', label: 'Slack: Acme', postsAs: '@Overdeck', people: [ADA, BOB] };
const GITHUB: ManagedBotRouteConnection = { provider: 'github', installationId: '9001', label: 'GitHub: acme', postsAs: '@acme-overdeck', people: null };

let routes: ManagedBotRouteView[];
let connections: ManagedBotRouteConnection[];
let isUnread: boolean;
let sends: Record<string, ManagedBotRouteDeliveryView[]>;
/** Every request that is not a read. */
let posts: { path: string; body: any }[];
let down: boolean;
let refusal: { status: number; body: object } | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function view(id: string, botId: string, { provider, installationId, requesters, operationId: _operation, ...fields }: any): ManagedBotRouteView {
  const of = BOTS.find((entry) => entry.id === botId)!;
  const connection = connections.find((entry) => entry.provider === provider && entry.installationId === installationId) ?? null;
  return {
    id, botId, hostId: 'env', provider, installationId, state: 'active', version: 1, createdAt: AT, updatedAt: AT, places: [], anywhere: false, projectKey: null, identity: null, ...fields,
    botName: of.name, botHandle: of.handle, botStatus: of.status, hostLabel: of.hostLabel, connection, example: `${connection?.postsAs ?? '@Overdeck'} @${of.handle} what changed since yesterday?`,
    requesters: requesters.map((person: object, index: number) => ({ ...person, grantId: `mbg_${index}` })),
  };
}
const delivery = (id: string, over: Partial<ManagedBotRouteDeliveryView> = {}): ManagedBotRouteDeliveryView =>
  ({ id, what: 'answer', state: 'delivered', reason: null, asker: 'Ada', place: '#dev', at: AT, nextAt: null, chat: 'mbc_1', ...over });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const { pathname } = new URL(String(input), 'http://localhost');
  if ((init?.method ?? 'GET') === 'GET') {
    if (pathname === '/api/managed-bots') return json({ bots: BOTS, mayManage: true });
    if (pathname === '/api/managed-bots/routes') return json({ routes, connections: isUnread ? [] : connections, connectionsUnread: isUnread });
    if (pathname === '/api/managed-bots/messengers') return json({ messengers: [] });
    if (pathname.endsWith('/deliveries')) return json({ deliveries: sends[pathname.split('/')[4]!] ?? [] });
    if (pathname.endsWith('/channels')) return json({ channels: [{ id: 'C0DEV', name: 'dev', isPrivate: false }, { id: 'C0OPS', name: 'ops', isPrivate: false }], truncated: false, channelProjects: {}, projects: [] });
    return json({ error: 'Not found' }, 404);
  }
  const body = JSON.parse(String(init?.body));
  posts.push({ path: pathname, body });
  if (refusal) return json(refusal.body, refusal.status);
  const [, , , first, second] = pathname.split('/') as [string, string, string, string, string];
  if (pathname.endsWith('/routes/preview')) return json({ example: '@Overdeck @ops what changed since yesterday?', botName: 'Ops', hostLabel: 'Desk', postsAs: '@Overdeck', lines: ['Ops does the work on Desk.', 'The answer is posted in the same thread by @Overdeck.'] });
  if (pathname.endsWith('/change')) {
    const route = routes.find(({ id }) => id === second)!;
    if (body.version !== route.version) return json({ error: 'Somebody changed this since you opened it. Look at it again.', code: 'stale-version', version: route.version }, 409);
    if (body.action === 'edit') routes = routes.map((entry) => (entry.id === second ? { ...view(second, entry.botId, { ...entry, ...body.fields, requesters: body.requesters }), version: entry.version + 1 } : entry));
    else {
      // What waited goes nowhere, and the mapping is gone.
      sends[second] = (sends[second] ?? []).map((row) => (row.state === 'waiting' ? { ...row, state: 'blocked' } : row));
      routes = routes.filter(({ id }) => id !== second);
      if (body.action === 'switch') routes = [...routes, view(`mbrt_${posts.length}`, body.botId, route)];
    }
    return json({ route: routes.find(({ id }) => id === second) ?? { ...route, state: 'off' }, replayed: false });
  }
  const made = view(`mbrt_${posts.length}`, first, body);
  routes = [...routes, made];
  return json({ route: made, replayed: false }, 201);
}

let client: QueryClient;
function show(ui = <ConnectionsManagedBotRoutes />, address = '/bots?view=accounts') {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const facts = async () => (await screen.findByTestId('bot-route-facts')).textContent;
const select = (label: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name: label }), { target: { value } });

beforeEach(() => {
  connections = [SLACK, GITHUB];
  routes = [view('mbrt_1', 'mb_ops', { provider: 'slack', installationId: 'T1', places: [{ id: 'C0DEV', label: '#dev' }], anywhere: true, projectKey: 'site', requesters: [ADA] })];
  sends = {}; posts = []; down = false; refusal = null; isUnread = false;
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('connections.ac1', () => {
  it('shows the name people write, who can ask, who does the work, who posts and who approves', async () => {
    show();
    expect(await screen.findByRole('heading', { name: 'Ops in Slack: Acme' })).toBeTruthy();
    const text = await facts();
    for (const part of ['Name there@ops', 'Write@Overdeck @ops what changed', 'TakesMessages without a bot name in #dev, and messages with its name everywhere else', 'Can askAda', 'WorksOps on Desk, in the project site', 'Answers as@Overdeck, in the same thread', 'ApprovesOnly you, in Overdeck.']) expect(text).toContain(part);
    expect(text).not.toContain('Bob');
  });

  it('opens the preview with the fields of the form, and neither saves nor sends anything', async () => {
    routes = [];
    show();
    await click('Connect a bot');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Bot' })));
    select('Bot', 'mb_ops');
    fireEvent.click(await screen.findByRole('checkbox', { name: '#dev' }));
    await click('Show what would happen');
    const preview = await screen.findByRole('region', { name: 'What would happen' });
    expect(preview.textContent).toContain('Nothing was sent and nothing was saved.');
    expect(preview.textContent).toContain('@Overdeck @ops what changed since yesterday?');
    const asked = { provider: 'slack', installationId: 'T1', places: [{ id: 'C0DEV', label: '#dev' }], anywhere: true, projectKey: 'site', identity: null, requesters: [ADA] };
    expect(posts).toEqual([{ path: '/api/managed-bots/mb_ops/routes/preview', body: asked }]);
    expect(routes).toEqual([]);

    // A change makes the preview old.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bob' }));
    expect(screen.queryByTestId('bot-route-preview')).toBeNull();
    await click('Connect');
    expect((await screen.findByRole('status')).textContent).toBe('Ops gets messages from Slack: Acme.');
    expect(posts[1]).toMatchObject({ path: '/api/managed-bots/mb_ops/routes', body: { ...asked, requesters: [ADA, BOB], operationId: expect.any(String) } });
    expect(await facts()).toContain('Can askAda, Bob');
  });

  it('takes repositories and logins for GitHub, and keeps the id of somebody who has access', async () => {
    routes = [view('mbrt_1', 'mb_docs', { provider: 'github', installationId: '9001', places: [{ id: 'acme/web', label: 'acme/web' }], requesters: [{ id: '77', label: 'ada' }] })];
    show();
    expect(await facts()).toContain('Name therebot:docs');
    await click('Edit Docs in GitHub: acme');
    const form = await screen.findByRole('form', { name: 'Edit Docs' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Repositories' }), { target: { value: 'acme/web, acme/api' } });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Who can ask it' }), { target: { value: 'Ada, @grace' } });
    await click('Save');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toMatchObject({
      action: 'edit', version: 1, requesters: [{ id: '77', label: 'ada' }, { id: 'grace', label: 'grace' }],
      fields: { places: [{ id: 'acme/web', label: 'acme/web' }, { id: 'acme/api', label: 'acme/api' }], anywhere: false, projectKey: null, identity: null },
    });
  });

  it('keeps what was typed when the server refuses, and says why', async () => {
    refusal = { status: 409, body: { error: 'Another bot takes the messages of #dev already.', code: 'place-taken' } };
    show(undefined, '/bots?view=accounts&route=mbrt_1');
    await click('Save');
    expect((await screen.findByRole('alert')).textContent).toBe('Another bot takes the messages of #dev already.');
    expect((screen.getByRole('checkbox', { name: '#dev' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '#dev' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /everywhere else/ }));
    await click('Save');
    expect((await screen.findByRole('alert')).textContent).toBe('Choose at least one place in which people can ask it.');
    expect(posts).toHaveLength(1);
  });
});

describe('connections.ac2', () => {
  it('disconnects after a question, and a new connection begins without the old answers', async () => {
    sends = { mbrt_1: [delivery('mbrd_2', { state: 'waiting', reason: 'The service was not reached.' }), delivery('mbrd_1')] };
    show();
    await click('Show answers: Ops in Slack: Acme');
    expect((await screen.findAllByTestId('bot-route-delivery')).map((row) => row.dataset['state'])).toEqual(['waiting', 'delivered']);
    await click('Disconnect Ops in Slack: Acme');
    const question = await screen.findByRole('alertdialog');
    expect(question.textContent).toContain('What Ops has not sent there yet is not sent any more');
    fireEvent.click(within(question).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(posts).toEqual([]);

    await click('Disconnect Ops in Slack: Acme');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByTestId('bot-route')).toBeNull());
    expect(posts).toEqual([{ path: '/api/managed-bots/routes/mbrt_1/change', body: { action: 'disconnect', version: 1, operationId: expect.any(String) } }]);
    expect(screen.getByRole('status').textContent).toBe('Ops gets nothing from Slack: Acme any more.');
    expect(sends['mbrt_1']!.map(({ state }) => state)).toEqual(['blocked', 'delivered']);

    await click('Connect a bot');
    select('Bot', 'mb_ops');
    await click('Connect');
    await click('Show answers: Ops in Slack: Acme');
    expect(await screen.findByText('It has not answered here yet.')).toBeTruthy();
    expect(posts).toHaveLength(2);
    expect(routes[0]!.id).not.toBe('mbrt_1');
  });

  it('gives an account to another bot and says where the earlier chats stay', async () => {
    routes = routes.map((route) => ({ ...route, identity: 'U0OPSAPP' }));
    show();
    await click(/^Give to another bot: Slack: Acme/);
    const form = await screen.findByRole('form', { name: 'Another bot for Slack: Acme' });
    expect(form.textContent).toContain('Earlier chats stay with the earlier bot, and the other one does not read them.');
    expect(form.textContent).toContain('The Slack app of the earlier bot does not go along.');
    expect(within(form).queryByRole('option', { name: /Ops/ })).toBeNull();
    fireEvent.click(within(form).getByRole('button', { name: 'Give it over' }));
    expect(await screen.findByRole('heading', { name: 'Docs in Slack: Acme' })).toBeTruthy();
    expect(posts[0]!.body).toMatchObject({ action: 'switch', version: 1, botId: 'mb_docs' });
    expect(screen.getByRole('status').textContent).toBe('Docs gets new messages from Slack: Acme. The chats of Ops stay with Ops.');
  });

  it('offers the other bots also when they come after the accounts', async () => {
    let arrive = (): void => undefined;
    const late = new Promise<void>((resolve) => { arrive = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), 'http://localhost').pathname === '/api/managed-bots') await late;
      return server(input, init);
    }));
    show();
    await click(/^Give to another bot: Slack: Acme/);
    expect(await screen.findByText('Loading the bots…')).toBeTruthy();
    arrive();
    const form = await screen.findByRole('form', { name: 'Another bot for Slack: Acme' });
    expect(document.activeElement).toBe(within(form).getByRole('combobox'));
    fireEvent.click(within(form).getByRole('button', { name: 'Give it over' }));
    await screen.findByRole('heading', { name: 'Docs in Slack: Acme' });
    expect(posts[0]!.body).toMatchObject({ botId: 'mb_docs' });
  });

  it('shows no preview of a form that was changed meanwhile', async () => {
    let arrive = (): void => undefined;
    const late = new Promise<void>((resolve) => { arrive = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/routes/preview')) await late;
      return server(input, init);
    }));
    show(undefined, '/bots?view=accounts&route=mbrt_1');
    await screen.findByRole('form', { name: 'Edit Ops' });
    await click('Show what would happen');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bob' }));
    await act(async () => { arrive(); });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Show what would happen' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('bot-route-preview')).toBeNull();
    await click('Show what would happen');
    expect(await screen.findByTestId('bot-route-preview')).toBeTruthy();
  });

  it('does not change a connection that somebody else changed meanwhile', async () => {
    show(undefined, '/bots?view=accounts&route=mbrt_1');
    await screen.findByRole('form', { name: 'Edit Ops' });
    routes = routes.map((route) => ({ ...route, version: 2 }));
    await act(async () => { await client.refetchQueries(); });
    await click('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('Somebody changed this since you opened it.');
  });
});

describe('the page', () => {
  it('links an answer to its chat, and says why one is not there', async () => {
    sends = { mbrt_1: [delivery('mbrd_1', { what: 'file', state: 'blocked', reason: 'This person may not ask the bot any more.' })] };
    show();
    await click('Show answers: Ops in Slack: Acme');
    const row = await screen.findByTestId('bot-route-delivery');
    expect(row.textContent).toContain('Not sent');
    expect(row.textContent).toContain('File for Ada · #dev');
    expect(row.textContent).toContain('This person may not ask the bot any more.');
    await click(/^Open the chat of Ada/);
    expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_1');
  });

  it('says what is missing when no account is connected, one is gone or nobody can tell', async () => {
    connections = [];
    routes = routes.map((route) => ({ ...route, connection: null }));
    const first = show();
    expect(await screen.findByText(/Nobody gets an answer from there until the account is connected again/)).toBeTruthy();
    first.unmount();
    routes = [];
    const second = show();
    expect(await screen.findByText(/No account is connected to this Overdeck yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Connect a bot' })).toBeNull();
    second.unmount();
    isUnread = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toContain('could not read all connected accounts');
    expect(screen.queryByText(/No account is connected/)).toBeNull();
  });

  it('keeps what it has when Overdeck does not answer, and tries again', async () => {
    down = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toContain(`Could not load the connected accounts. ${UNREACHABLE}`);
    down = false;
    await click('Try again');
    await facts();
    down = true;
    await act(async () => { await client.refetchQueries(); });
    expect((await screen.findByRole('alert')).textContent).toContain('This page may be old.');
    expect(await facts()).toContain('Can askAda');
  });

  it('is reached from the Bots page and from the question before a vendor bot is connected', async () => {
    const first = show(<ManagedBotRoutesEntry />, '/bots');
    await screen.findByText(/One is connected\./);
    await click('Show accounts');
    expect(window.location.search).toBe('?view=accounts');
    first.unmount();
    const MACHINE = { signedIn: true, relayAddon: 'yes', publicMcp: null, relay: null, manageUrl: null } as unknown as MachineFacts;
    act(() => useBotsFlowStore.setState({ dialog: { platform: 'claude', kind: 'consent' } }));
    show(<BotConnectDialog facts={MACHINE} account={null} />, '/bots');
    await click('connect it to that account');
    expect(window.location.search).toBe('?view=accounts');
    expect(useBotsFlowStore.getState().dialog).toBeNull();
  });
});
