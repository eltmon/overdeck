/** PAN-8200 WI-3: the bots on a phone, inside the phone shell, next to a desktop on the same Overdeck. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotItem, ManagedBotWaitingEffect } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', async (original) => ({ ...(await original<object>()), dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
vi.mock('../../EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../../mobile/NetworkLine', () => ({ NetworkLine: () => null }));
vi.mock('../../NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../push/TurnOnNotificationsButton', () => ({ TurnOnNotificationsButton: () => null, pushSupport: () => ({ ok: false }) }));
vi.mock('../../mobile/browser/MobileBrowserFloat', () => ({ MobileBrowserFloat: () => null }));
vi.mock('../../mobile/PhoneHome', () => ({ PhoneHome: () => <h2>Your work</h2> }));
vi.mock('../../mobile/MobileIssueSheet', () => ({ MobileIssueSheet: ({ issueId }: { issueId: string }) => <h2>{`the issue ${issueId}`}</h2> }));
vi.mock('../../../lib/notificationPause', async (original) => ({ ...(await original<object>()), useNotificationPauseSync: () => {} }));
vi.mock('../../../lib/toApprove', async (original) => {
  const real = await original<typeof import('../../../lib/toApprove')>();
  return { ...real, useToApprove: () => ({ feed: real.EMPTY_TO_APPROVE, loaded: true }) };
});

import { useConnectionState } from '../../../lib/connectionState';
import { DialogProvider } from '../../DialogProvider';
import MobileApp from '../../mobile/MobileApp';
import type { PhoneCapabilities } from '../../mobile/phoneCapabilities';
import { ReviewManagedBotAuthority } from '../authority-review';
import { botsPath } from '../managedBotChatsApi';
import { keepBotDraftsOf, useChatDrafts } from '../surfaces-drafts';
import { phoneTargetOf } from '../surfaces-phone';

const AT = '2026-12-31T12:00:00.000Z';
const OPERATOR = { kind: 'operator' as const, id: 'h', label: 'You' };
const bot = (id: string, name: string) => ({
  kind: 'managed', id, name, handle: name.toLowerCase(), avatar: 'bot', purpose: '', status: 'active', availability: 'available', hostId: 'h', hostLabel: 'Desk', revision: 1,
  runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: [], skills: [], inFlight: 0, pinned: false, lastUsedAt: null, createdAt: AT, updatedAt: AT,
});
const step = (id: string): ManagedBotWaitingEffect => ({
  effect: { id, jobId: 'mbj_1', botId: 'mb_ops', hostId: 'h', action: 'pull-request.merge', resource: 'acme/site#7', args: '{"method":"squash"}', revision: '4f1c2ab', status: 'waiting', code: null, digest: `digest-${id}`, createdAt: AT, expiresAt: '2027-12-31T13:00:00.000Z' },
  hostLabel: 'Desk', projectKey: null, principal: OPERATOR, source: 'dashboard', grant: null, chain: [{ jobId: 'mbj_1', botId: 'mb_ops', botName: 'Ops' }], tool: null, chatId: 'mbc_1',
} as unknown as ManagedBotWaitingEffect);

let waiting: ManagedBotWaitingEffect[];
let receipts: object[];
let items: ManagedBotItem[];
let mayManage: boolean;
let isDown: boolean;
/** The decisions that changed something, and all that arrived. */
let settled: string[];
let arrived: string[];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (isDown) throw new TypeError('Failed to fetch');
  const { pathname } = new URL(String(input), 'http://x');
  if ((init?.method ?? 'GET') !== 'GET') {
    arrived.push(pathname);
    const decided = /^\/api\/managed-bots\/effects\/(\w+)\/decide$/.exec(pathname)?.[1];
    if (!decided) return json({ error: 'no' }, 404);
    if (!waiting.some(({ effect }) => effect.id === decided)) return json({ error: 'closed', code: 'closed', effect: { id: decided, status: 'done', code: null } }, 409);
    settled.push(`${decided}:${(JSON.parse(String(init?.body)) as { decision: string }).decision}`);
    waiting = waiting.filter(({ effect }) => effect.id !== decided);
    receipts = [{ seq: 2, at: AT, botId: 'mb_ops', jobId: null, effectId: decided, kind: 'effect', outcome: 'done', code: null, principal: OPERATOR, action: 'pull-request.merge' }];
    return json({ effect: { id: decided, status: 'done', code: null } });
  }
  const chat = { id: 'mbc_1', botId: 'mb_ops', kind: 'side', title: 'Fix the login', projectKey: null, runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, mine: true, closedAt: null, unread: 0, lastMessageAt: AT, adoptedConversation: null, session: null, revision: 1 };
  switch (pathname) {
    case '/api/managed-bots': return json({ bots: [bot('mb_ops', 'Ops'), bot('mb_docs', 'Docs')], mayManage });
    case '/api/managed-bots/authority': return json({ bots: [{ id: 'mb_ops', name: 'Ops', status: 'active', projects: [] }], waiting, grants: [], mayAdminister: true, receipts });
    case '/api/managed-bots/items': return json({ items });
    case '/api/managed-bots/chats': return json({ chats: [chat] });
    case '/api/managed-bots/chats/mbc_1': return json({ chat, messages: [], hasMore: false, members: [] });
    case '/api/managed-bots/work': return json({ work: [] });
    default: return json({ error: `no route ${pathname}` }, 404);
  }
}

const address = () => `${window.location.pathname}${window.location.search}`;
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function phone(path: string, capabilities?: PhoneCapabilities) {
  window.history.pushState(null, '', path);
  return render(<QueryClientProvider client={newClient()}><DialogProvider><MobileApp capabilities={capabilities} /></DialogProvider></QueryClientProvider>);
}
const app = (machineKey: string, extra: Partial<PhoneCapabilities> = {}) => ({ machineLabel: machineKey, machineKey, secretSuggestion: async () => null, pickAttachments: async () => [], openSettings: () => {}, openMachines: () => {}, ...extra }) as PhoneCapabilities;
const setOnline = (isOnline: boolean) => act(async () => {
  vi.stubGlobal('navigator', new Proxy(window.navigator, { get: (target, key) => (key === 'onLine' ? isOnline : Reflect.get(target, key, target)) }));
  useConnectionState.setState({ online: isOnline } as never);
  window.dispatchEvent(new Event(isOnline ? 'online' : 'offline'));
});

beforeEach(() => {
  waiting = [step('mbe_1'), step('mbe_2')];
  [receipts, items, settled, arrived, mayManage, isDown] = [[], [], [], [], true, false];
  useChatDrafts.setState({ drafts: {} });
  vi.stubGlobal('fetch', vi.fn(server));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  keepBotDraftsOf([]);
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('phone.ac1', () => {
  it('settles a step once when the phone and the desktop have it open, and tells the other one what became of it', async () => {
    const onPhone = within(phone('/m/bots?view=approvals&step=mbe_1').container);
    const onDesk = within(render(<QueryClientProvider client={newClient()}><DialogProvider><ReviewManagedBotAuthority stepId="mbe_1" /></DialogProvider></QueryClientProvider>).container);
    const approve = (view: typeof onPhone) => view.findAllByRole('button', { name: 'Approve once: pull-request.merge for Ops' });
    const [[phoneButton], [deskButton]] = [await approve(onPhone), await approve(onDesk)];
    fireEvent.click(deskButton!);
    expect(await onDesk.findByText('You approved pull-request.merge. It is done.')).toBeInTheDocument();
    fireEvent.click(phoneButton!);
    expect(await onPhone.findByRole('alert')).toHaveTextContent('pull-request.merge was decided before, here or on another device. Your decision changed nothing. It is done.');
    expect(settled).toEqual(['mbe_1:approve']);
  });

  it('decides nothing without a network and nothing later, and shows the outcome when it is back', async () => {
    phone('/m/bots?view=approvals&step=mbe_1');
    const [approve] = await screen.findAllByRole('button', { name: 'Approve once: pull-request.merge for Ops' });
    isDown = true;
    await setOnline(false);
    fireEvent.click(approve!);
    await waitFor(() => expect(screen.getAllByRole('alert').map(({ textContent }) => textContent).join()).toMatch(/Nothing is sent later/));
    // In the meantime the operator decides at the desktop.
    waiting = waiting.slice(1);
    receipts = [{ seq: 2, at: AT, botId: 'mb_ops', jobId: null, effectId: 'mbe_1', kind: 'authorization', outcome: 'denied', code: null, principal: OPERATOR, action: 'pull-request.merge' }];
    isDown = false;
    await setOnline(true);
    await waitFor(() => expect(screen.getAllByTestId('managed-bot-step')).toHaveLength(1));
    expect(screen.getByTestId('managed-bot-authority')).toHaveTextContent('You denied pull-request.merge for Ops.');
    expect(arrived).toEqual([]);
  });

  it('reads the steps again when the phone comes back from the pocket, before anything can be decided', async () => {
    phone('/m/bots?view=approvals');
    await waitFor(() => expect(screen.getAllByTestId('managed-bot-step')).toHaveLength(2));
    let answer = () => {};
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/authority')) await new Promise<void>((resolve) => { answer = resolve; });
      return server(input, init);
    }));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    const [approve] = screen.getAllByRole('button', { name: 'Approve once: pull-request.merge for Ops' });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('managed-bot-steps-note')).toHaveTextContent('Looking whether these still wait…');
    fireEvent.click(approve!);
    expect(arrived).toEqual([]);
    await act(async () => answer());
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Approve once: pull-request.merge for Ops' })[0]).toHaveAttribute('aria-disabled', 'false'));
  });
});

describe('phone.ac2', () => {
  it('leads from the list to a bot and its chat, names the bot in the header, and goes back one step each time', async () => {
    phone('/m/bots');
    fireEvent.click(await screen.findByRole('button', { name: /^Ops/ }));
    expect(address()).toBe('/m/bots?bot=mb_ops&host=h&view=home');
    expect(await screen.findByRole('navigation', { name: 'Pages of Ops' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Pages of Ops' })).getByRole('button', { name: 'Chats' }));
    fireEvent.click(await screen.findByRole('button', { name: /Fix the login/ }));
    expect(address()).toBe('/m/bots?bot=mb_ops&chat=mbc_1');
    // The room belongs to the messages: no tabs of the bot and no sections of the phone.
    expect(await screen.findByRole('log', { name: 'Messages' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pages of Ops' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Ops' })).toBeInTheDocument();
    for (const before of ['/m/bots?bot=mb_ops', '/m/bots?bot=mb_ops&host=h&view=home', '/m/bots']) {
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await waitFor(() => expect(address()).toBe(before));
    }
  });

  it('shows the bots of the phone alone at their address, with what is about all of them', async () => {
    phone('/m/bots');
    const list = await screen.findByRole('list', { name: 'All of them' });
    expect(within(list).getAllByRole('button').map((button) => button.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Approvals'), expect.stringContaining('Automations')]));
    fireEvent.click(within(list).getByRole('button', { name: /^Approvals/ }));
    expect(address()).toBe('/m/bots?view=approvals');
    expect(await screen.findAllByTestId('managed-bot-step')).toHaveLength(2);
  });

  it('shows a paired phone what it may do, and says where the profile is changed', async () => {
    mayManage = false;
    phone('/m/bots?bot=mb_ops&view=home', app('desk'));
    expect(await screen.findByTestId('bot-not-from-here')).toHaveTextContent('are changed in the dashboard on the computer');
    expect(screen.queryByRole('button', { name: 'Edit Ops' })).toBeNull();
    expect(screen.getByRole('form', { name: 'Start something with Ops' })).toBeInTheDocument();
  });

  it('keeps a draft through a restart of the app, and never shows it at another computer', async () => {
    const chat = '/m/bots?bot=mb_ops&chat=mbc_1';
    const view = phone(chat, app('desk'));
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'Half a thought' } });
    view.unmount();
    const attic = phone(chat, app('attic'));
    expect(await screen.findByLabelText('Message')).toHaveValue('');
    attic.unmount();
    // A restart: the page has no memory, only the storage of the phone.
    useChatDrafts.setState({ drafts: {} });
    phone(chat, app('desk'));
    expect(await screen.findByLabelText('Message')).toHaveValue('Half a thought');
    expect(arrived).toEqual([]);
  });

  it('opens a link at its place on the phone, and names what only the computer has', () => {
    const at = (href: string, download = '') => phoneTargetOf({ href, download }, 'https://deck.test');
    expect(at('https://deck.test/bots?view=items&item=mbi_1')).toEqual({ kind: 'phone', path: '/m/bots?view=items&item=mbi_1' });
    expect(at('https://deck.test/issues/PAN-12')).toMatchObject({ kind: 'phone', path: expect.stringMatching(/^\/m.*PAN-12/) });
    expect(at('https://deck.test/api/managed-bots/files/f1', 'plan.pdf')).toEqual({ kind: 'file', url: '/api/managed-bots/files/f1', name: 'plan.pdf' });
    expect(at('https://github.com/acme/site/pull/7')).toEqual({ kind: 'outside', url: 'https://github.com/acme/site/pull/7' });
    expect(at('https://deck.test/agents?view=policy')).toEqual({ kind: 'computer' });
    expect(botsPath({ view: 'approvals' })).toBe('/bots?view=approvals');
  });
});
