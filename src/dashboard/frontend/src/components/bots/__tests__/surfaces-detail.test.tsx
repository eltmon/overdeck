/** PAN-8200 WI-2: the page of one bot, against a small in-memory server: its tabs, a job with all it links to, Back, and a bot whose computer is away. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_BOT_HABITS, type ManagedBotChatMessage, type ManagedBotChatView, type ManagedBotEntry, type ManagedBotHabitChoices, managedBotHabitsFrom, type ManagedBotItem, type ManagedBotRule,
  type ManagedBotWaitingEffect, type ManagedBotWorkProgress, NO_MANAGED_BOT_HABIT_CHOICES,
} from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
vi.mock('../../chat/ConversationPanel', () => ({ ConversationPanel: ({ conversation, hideComposer }: { conversation: { name: string }; hideComposer?: boolean }) => <div data-testid="panel" data-composer={!hideComposer}>{conversation.name}</div> }));

import { DialogProvider } from '../../DialogProvider';
import type { McpSignIn } from '../../Settings/anywhere/anywhereApi';
import { BotSessionNotice } from '../BotSessionNotice';
import { BotsPage } from '../BotsPage';
import { useChatDrafts, useItemDrafts } from '../surfaces-drafts';
import { jobsOf } from '../surfaces-work';

const AT = '2026-12-31T12:00:00.000Z';
const OPERATOR = { kind: 'operator' as const, id: 'env', label: 'You' };
const RUNTIME = { harness: 'claude-code' as const, model: 'claude-sonnet-5-6', effort: 'high' as const };
const bot = (id: string, name: string, over: Partial<ManagedBotEntry> = {}): ManagedBotEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: RUNTIME, projects: [], skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0, ...over,
} as ManagedBotEntry);
const chat = (id: string, title: string, over: Partial<ManagedBotChatView> = {}): ManagedBotChatView => ({
  id, botId: 'mb_ops', kind: 'side', title, projectKey: null, runtime: RUNTIME, mine: true, closedAt: null, unread: 0, lastMessageAt: AT, adoptedConversation: null, session: null, revision: 1, ...over,
});
const item = (id: string, title: string, over: Partial<ManagedBotItem> = {}): ManagedBotItem => ({
  detail: 'full', id, botId: 'mb_ops', botName: 'Ops', title, state: 'working', version: 1, urgent: false, dueAt: null, projectKey: null, owner: OPERATOR, mine: true,
  assignee: { kind: 'bot', id: 'mb_ops', name: 'Ops' }, chat: null, thread: null, event: null, issue: null, pullRequest: null, workers: [], evidence: [], destinations: [], wait: null, decision: null,
  dependencies: [], undelivered: null, createdAt: AT, updatedAt: AT, ...over,
} as ManagedBotItem);
const step = (id: string, chatId: string): ManagedBotWaitingEffect => ({
  effect: { id, jobId: 'mbj_1', botId: 'mb_ops', hostId: 'env', action: 'github.comment', resource: 'acme/site#12', args: '{}', revision: null, status: 'waiting', code: null, digest: 'd', createdAt: AT, expiresAt: AT },
  hostLabel: 'Desk', projectKey: null, principal: OPERATOR, source: 'dashboard', chain: [{ jobId: 'mbj_1', botId: 'mb_ops', botName: 'Ops' }], chatId, tool: null, grant: null,
} as unknown as ManagedBotWaitingEffect);
const work = (id: string, issueId: string | null, over: Partial<ManagedBotWorkProgress> = {}): ManagedBotWorkProgress => ({
  work: { id, botId: 'mb_ops', target: { kind: 'issue', ref: issueId ?? 'acme/site#9', url: null, repository: 'acme/site', number: 9 }, projectKey: 'site', issueId, mode: 'change', route: 'chat', chatId: 'mbc_fix', agentId: null, workers: true, track: true, createdAt: AT },
  state: 'open', startedAt: AT, stoppedAt: null, issue: issueId === null ? null : { id: issueId, state: null }, agent: null, repositories: [], pullRequests: [], tasks: [], open: [], ...over,
} as unknown as ManagedBotWorkProgress);
const FIX = work('mbw_fix', 'PAN-12', {
  pullRequests: [{ repository: 'acme/site', number: 31, url: 'https://github.com/acme/site/pull/31', state: 'open', checks: 'passing' }],
  tasks: [{ name: 'tests', state: 'done', code: null, after: [], workerId: 'agent-pan-12-w1', branch: 'feature/pan-12-w1', repo: null, report: { status: 'done', text: 'All 14 tests pass' }, costUsd: null, transcript: null, helpers: [] }],
} as unknown as Partial<ManagedBotWorkProgress>);

let bots: ManagedBotEntry[];
let chats: ManagedBotChatView[];
let messages: ManagedBotChatMessage[];
let items: ManagedBotItem[];
let works: ManagedBotWorkProgress[];
let waiting: ManagedBotWaitingEffect[];
let rules: ManagedBotRule[];
let habits: Record<string, { choices: ManagedBotHabitChoices; revision: number }>;
let signIns: McpSignIn[];
let isDown: boolean;
let posts: { path: string; body: Record<string, any> }[];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (isDown) throw new TypeError('Failed to fetch');
  const { pathname, searchParams } = new URL(String(input), 'http://localhost');
  if (init?.method === 'POST') {
    const body = JSON.parse(String(init.body)) as Record<string, any>;
    posts.push({ path: pathname, body });
    if (pathname === '/api/managed-bots/habits') {
      const key = body['bot'] ?? 'machine';
      if (body['revision'] !== habits[key]!.revision) return json({ error: 'This was changed on another screen meanwhile.', code: 'stale-revision' }, 409);
      habits[key] = { choices: body['choices'], revision: body['revision'] + 1 };
      return json(habitsOf(body['bot']));
    }
    if (pathname === '/api/managed-bots/mb_ops/chats') {
      const made = chat('mbc_new', 'New chat', { projectKey: body['project'] });
      chats = [...chats, made];
      return json({ chat: made }, 201);
    }
    if (pathname.endsWith('/messages')) return json({ message: { id: 'mbm_new', status: 'waiting' } }, 202);
    if (pathname === '/api/managed-bots/mb_ops/state') {
      bots = bots.map((entry) => (entry.id === 'mb_ops' ? { ...entry, status: body['action'] === 'pause' ? 'paused' : 'active', revision: entry.revision + 1 } : entry));
      return json({ bot: bots[0] });
    }
    return json({ chat: chats[0], message: {} });
  }
  const one = /^\/api\/managed-bots\/work\/(.+)$/.exec(pathname);
  if (one) { const found = works.find((entry) => entry.work.id === one[1]); return found ? json({ work: found }) : json({ error: 'There is no such work.', code: 'unknown-work' }, 404); }
  const named = /^\/api\/managed-bots\/chats\/(.+)$/.exec(pathname);
  if (named) { const found = chats.find(({ id }) => id === named[1]); return found ? json({ chat: found, messages, hasMore: false, members: [] }) : json({ error: 'There is no such chat.', code: 'unknown-chat' }, 404); }
  const history = /^\/api\/managed-bots\/items\/(.+)$/.exec(pathname);
  if (history) return json({ item: items[0], history: [] });
  switch (pathname) {
    case '/api/managed-bots': return json({ bots, mayManage: true });
    case '/api/managed-bots/chats': return json({ chats });
    case '/api/managed-bots/items': return json({ items });
    case '/api/managed-bots/rooms': return json({ rooms: [], unreachable: [], mayCreate: true });
    case '/api/managed-bots/rules': return json({ rules });
    case '/api/managed-bots/layout': return json({ layout: { folders: [], places: [], pins: [] }, revision: 0 });
    case '/api/managed-bots/work': return json({ work: searchParams.has('chat') ? works.filter((entry) => entry.work.chatId === searchParams.get('chat')) : works });
    case '/api/managed-bots/habits': return json(habitsOf(searchParams.get('bot')));
    case '/api/managed-bots/authority': return json({ bots: [], waiting, grants: [], mayAdminister: true, receipts: [{ seq: 1, at: AT, botId: 'mb_ops', jobId: null, effectId: 'mbe_1', kind: 'effect', outcome: 'waiting', code: null, principal: OPERATOR, action: 'github.comment' }] });
    case '/api/mcp-oauth/sign-ins': return json({ signIns });
    case '/api/connectors': return json({ connectors: [], requests: [] });
    case '/api/conversations/mbot-fix': return json({ name: 'mbot-fix' });
    default: return json({ error: `no route ${pathname}` }, 404);
  }
}
function habitsOf(id: string | null) {
  const machine = habits['machine']!.choices;
  return id === null
    ? { ...habits['machine'], fallback: MANAGED_BOT_HABITS, habits: managedBotHabitsFrom(machine) }
    : { ...habits[id], fallback: managedBotHabitsFrom(machine), habits: managedBotHabitsFrom(habits[id]!.choices, machine) };
}

let client: QueryClient;
function show(address: string) {
  cleanup();
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><BotsPage /></DialogProvider></QueryClientProvider>);
}
/** What the browser does: the entry comes back with its state, and then the page hears of it. */
function back(entry: { url: string; state: unknown }) {
  act(() => {
    window.history.replaceState(entry.state, '', entry.url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}
const here = () => ({ url: `${window.location.pathname}${window.location.search}`, state: window.history.state as unknown });
const poll = () => act(async () => { await client.refetchQueries(); });
const tab = (name: string) => within(screen.getByRole('navigation', { name: 'Pages of Ops' })).getByRole('button', { name });
const scroller = () => screen.getByTestId('bots-page-scroll');
const scrollTo = (box: HTMLElement, top: number) => { box.scrollTop = top; fireEvent.scroll(box); };

beforeEach(() => {
  bots = [bot('mb_ops', 'Ops', { projects: ['site'] }), bot('mb_docs', 'Docs')];
  chats = [chat('mbc_fix', 'Fix the login', { session: 'mbot-fix' })];
  messages = [];
  items = [];
  works = [];
  waiting = [];
  rules = [];
  habits = { machine: { choices: NO_MANAGED_BOT_HABIT_CHOICES, revision: 0 }, mb_ops: { choices: NO_MANAGED_BOT_HABIT_CHOICES, revision: 0 }, mb_docs: { choices: NO_MANAGED_BOT_HABIT_CHOICES, revision: 0 } };
  signIns = [];
  isDown = false;
  posts = [];
  useChatDrafts.setState({ drafts: {} });
  useItemDrafts.setState({ drafts: {} });
  vi.stubGlobal('fetch', vi.fn(server));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the page of a bot', () => {
  it('says where it runs and as what, and has a tab for each part', async () => {
    show('/bots?bot=mb_ops&view=home');
    await waitFor(() => expect(tab('Home')).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByTestId('bot-runs-as')).toHaveTextContent('Desk · Claude Code · claude-sonnet-5-6 · high');
    expect(within(screen.getByRole('navigation', { name: 'Pages of Ops' })).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['Home', 'Chats', 'Work', 'Activity', 'Automations', 'Connections', 'Memory', 'Access', 'Usage']);
    fireEvent.click(tab('Chats'));
    expect(window.location.search).toBe('?bot=mb_ops');
    expect(await screen.findByTestId('bot-chats')).toBeInTheDocument();
    expect(tab('Chats')).toHaveAttribute('aria-current', 'page');
  });

  it('starts something without a project, once, and goes to its chat', async () => {
    show('/bots?bot=mb_ops&view=home');
    const form = await screen.findByRole('form', { name: 'Start something with Ops' });
    fireEvent.change(within(form).getByLabelText('Start something'), { target: { value: 'Look at the logs' } });
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_new'));
    expect(posts.map(({ path }) => path)).toEqual(['/api/managed-bots/mb_ops/chats', '/api/managed-bots/chats/mbc_new/messages']);
    expect(posts[0]!.body).toMatchObject({ kind: 'side', project: null });
    expect(posts[1]!.body).toMatchObject({ text: 'Look at the logs' });
  });

  it('shows only its own rules, and a new one starts on its page', async () => {
    const rule = (id: string, botId: string, name: string) => ({ id, botId, botName: botId, name, task: 't', state: 'enabled', version: 1, owner: OPERATOR, mine: true, projectKey: null, proposedByBot: false, trigger: { kind: 'cron', cron: '0 9 * * *', timeZone: 'UTC' }, destination: { kind: 'home' }, nextFireAt: null, lastRun: null }) as unknown as ManagedBotRule;
    rules = [rule('r1', 'mb_ops', 'Morning look'), rule('r2', 'mb_docs', 'Docs check')];
    show('/bots?bot=mb_ops&view=automations');
    expect(await screen.findByRole('heading', { name: 'Morning look' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Docs check' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
    expect(window.location.search).toBe('?bot=mb_ops&view=automations&rule=new');
  });

  it('shows the commands of a session to read, and the session leads back to its chat', async () => {
    show('/bots?bot=mb_ops&view=activity');
    fireEvent.click(await screen.findByRole('button', { name: 'Commands of Fix the login' }));
    expect(await screen.findByTestId('panel')).toHaveTextContent('mbot-fix');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-composer', 'false');
    expect(screen.getByRole('list', { name: 'Record' })).toHaveTextContent('Ops asked for github.comment.');
    cleanup();
    render(<QueryClientProvider client={client}><BotSessionNotice conversation="release-talk" /><BotSessionNotice conversation="mbot-fix" /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open the chat' }));
    expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_fix');
  });
});

describe('a linked job', () => {
  beforeEach(() => {
    works = [FIX];
    items = [item('mbi_fix', 'Repair the login', { issue: { id: 'PAN-12', state: null }, chat: { id: 'mbc_fix', title: 'Fix the login' }, workers: [{ ref: 'agent-pan-12-w1', status: 'ended' }], evidence: ['https://ci.example.com/run/7'] } as Partial<ManagedBotItem>)];
    waiting = [step('mbe_mine', 'mbc_fix'), step('mbe_other', 'mbc_else')];
  });

  it('opens its exact thread, worker, evidence and decision', async () => {
    show('/bots?bot=mb_ops&view=work');
    fireEvent.click(await screen.findByRole('button', { name: /Repair the login/ }));
    expect(window.location.search).toBe('?bot=mb_ops&view=work&work=mbw_fix');
    const job = await screen.findByTestId('bot-job');
    expect(await within(job).findByRole('link', { name: 'Open the worker tests' })).toHaveAttribute('href', expect.stringContaining('agent-pan-12-w1'));
    expect(within(job).getByText('All 14 tests pass')).toBeInTheDocument();
    expect(within(job).getByRole('link', { name: 'acme/site#31' })).toHaveAttribute('href', 'https://github.com/acme/site/pull/31');
    expect(within(job).getByRole('link', { name: /ci\.example\.com/ })).toHaveAttribute('href', 'https://ci.example.com/run/7');
    const jobPage = here();
    fireEvent.click(await within(job).findByRole('button', { name: 'Open the chat “Fix the login”' }));
    expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_fix');
    back(jobPage);
    const decisions = await screen.findByRole('list', { name: 'Needs you' });
    expect(within(decisions).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(decisions).getByRole('button'));
    expect(window.location.search).toBe('?view=approvals&step=mbe_mine');
  });

  it('says so when the job is gone, and shows no other one', async () => {
    show('/bots?bot=mb_ops&view=work&work=mbw_gone');
    expect(await screen.findByText('That job is not here any more, or you may not see it.')).toBeInTheDocument();
    expect(screen.queryByText('Repair the login')).toBeNull();
  });

  it('makes one job of the work and its item, and keeps other items of the same chat apart', () => {
    const other = item('mbi_other', 'Write the notes', { chat: { id: 'mbc_fix', title: 'Fix the login' } } as Partial<ManagedBotItem>);
    const jobs = jobsOf('mb_ops', [FIX], [other, items[0]!, item('mbi_docs', 'Not of this bot', { botId: 'mb_docs' })]);
    expect(jobs.map(({ key, title }) => [key, title])).toEqual([['mbw_fix', 'Repair the login'], ['mbi_other', 'Write the notes']]);
  });
});

describe('Back', () => {
  it('brings back the row that was open, the text that was begun and the place in the page', async () => {
    items = [item('mbi_1', 'First'), item('mbi_2', 'Second', { chat: { id: 'mbc_fix', title: 'Fix the login' } } as Partial<ManagedBotItem>)];
    show('/bots?view=items');
    fireEvent.click(await screen.findByRole('button', { name: 'Details of Second' }));
    fireEvent.click(screen.getByRole('button', { name: 'Write: Second' }));
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Not sent yet' } });
    fireEvent.change(screen.getByLabelText('Search items'), { target: { value: 'second' } });
    scrollTo(scroller(), 240);
    const list = here();
    fireEvent.click(screen.getByRole('button', { name: 'Open the chat Fix the login' }));
    expect(await screen.findByTestId('bot-chats')).toBeInTheDocument();
    scrollTo(scroller(), 0);
    back(list);
    expect(await screen.findByLabelText('Text')).toHaveValue('Not sent yet');
    expect(screen.getByLabelText('Search items')).toHaveValue('second');
    expect(screen.queryByRole('heading', { name: 'First' })).toBeNull();
    await waitFor(() => expect(scroller().scrollTop).toBe(240));
  });

  it('brings back the draft and the place in a chat, and a new visit starts at the end', async () => {
    messages = [1, 2, 3].map((seq) => ({ id: `m${seq}`, seq, from: 'bot', author: null, mine: false, text: `Line ${seq}`, files: [], status: null, code: null, attempt: 0, at: AT }));
    show('/bots?bot=mb_ops&chat=mbc_fix');
    await screen.findByText('Line 3');
    const log = () => screen.getByRole('log', { name: 'Messages' });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Half a thought' } });
    Object.defineProperty(log(), 'scrollHeight', { value: 900, configurable: true });
    scrollTo(log(), 900);
    scrollTo(log(), 130);
    const at = here();
    fireEvent.click(tab('Home'));
    await screen.findByTestId('bot-home');
    back(at);
    expect(await screen.findByLabelText('Message')).toHaveValue('Half a thought');
    await waitFor(() => expect(log().scrollTop).toBe(130));
    fireEvent.click(tab('Home'));
    fireEvent.click(tab('Chats'));
    await screen.findByText('Line 3');
    expect(log().scrollTop).not.toBe(130);
  });

  it('stays at the newest message when a text grows before the browser tells of the scroll, until somebody goes up', async () => {
    const observers: { told: () => void; seen: Element[] }[] = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly entry: (typeof observers)[number];
      constructor(told: () => void) { observers.push(this.entry = { told, seen: [] }); }
      observe(element: Element) { this.entry.seen.push(element); }
      disconnect() {}
      unobserve() {}
    });
    messages = [{ id: 'm1', seq: 1, from: 'bot', author: null, mine: false, text: 'A long answer', files: [], status: null, code: null, attempt: 0, at: AT }];
    show('/bots?bot=mb_ops&chat=mbc_fix');
    await screen.findByText('A long answer');
    const log = screen.getByRole('log', { name: 'Messages' });
    const grow = (height: number) => Object.defineProperty(log, 'scrollHeight', { value: height, configurable: true });
    const tell = () => act(() => { for (const { told, seen } of observers) if (seen.includes(log.querySelector('ol')!)) told(); });
    grow(900);
    fireEvent.scroll(log);
    tell();
    expect(log.scrollTop).toBe(900);
    fireEvent.scroll(log);
    scrollTo(log, 300);
    grow(1_200);
    tell();
    expect(log.scrollTop).toBe(300);
  });
});

describe('a bot that is paused or away', () => {
  it('shows the last known status of an offline computer, and starts and changes nothing there', async () => {
    bots[0] = bot('mb_ops', 'Ops', { hostLabel: 'Attic', availability: 'unavailable', inFlight: 2 });
    items = [item('mbi_1', 'Wait for it', { state: 'planned' })];
    show('/bots?bot=mb_ops&view=home');
    expect(await screen.findByTestId('bot-last-known')).toHaveTextContent('Attic is offline. Last known: active, 2 tasks in flight.');
    const start = screen.getByRole('form', { name: 'Start something with Ops' });
    fireEvent.change(within(start).getByLabelText('Start something'), { target: { value: 'Do it now' } });
    fireEvent.submit(start);
    expect(within(start).getByRole('button', { name: 'Start' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Edit Ops' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Archive Ops' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause Ops' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume Ops' })).toBeDisabled());
    expect(posts.map(({ path }) => path)).toEqual(['/api/managed-bots/mb_ops/state']);

    bots[0] = bot('mb_ops', 'Ops', { hostLabel: 'Attic' });
    await poll();
    // It is back: the text is still there, and nobody sent it.
    await waitFor(() => expect(screen.queryByTestId('bot-last-known')).toBeNull());
    expect(screen.getByLabelText('Start something')).toHaveValue('Do it now');
    expect(posts).toHaveLength(1);
  });

  it('lets no item go on at a paused bot, and says why', async () => {
    bots[0] = bot('mb_ops', 'Ops', { status: 'paused' });
    items = [item('mbi_1', 'Wait for it', { state: 'planned' })];
    show('/bots?bot=mb_ops&view=work&item=mbi_1');
    expect(await screen.findByRole('button', { name: 'Go on now: Wait for it' })).toBeDisabled();
    expect(screen.getByText('Ops is paused. It can go on after that.')).toBeInTheDocument();
  });

  it('keeps what it knew when Overdeck does not answer', async () => {
    show('/bots?bot=mb_ops&view=home');
    await screen.findByRole('button', { name: 'Edit Ops' });
    isDown = true;
    await poll();
    await waitFor(() => expect(screen.getByTestId('bot-last-known')).toHaveTextContent(/Overdeck does not answer\. Last known at .+: active, no task in flight\./));
    expect(screen.getByRole('button', { name: 'Edit Ops' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
  });
});

describe('a bot that was connected from outside', () => {
  it('keeps its tasks, its pairing and the way to take it away, and has no page of a managed bot', async () => {
    signIns = [{ familyId: 'fam-1', clientId: 'client-1', clientName: 'ChatGPT', level: 'operate', scopes: ['read:state', 'tell'], createdAt: AT, lastUsedAt: null, accessExpiresAt: null, refreshExpiresAt: '2027-12-31T00:00:00Z', headless: false }];
    show('/bots?client=client-1');
    const panel = await screen.findByTestId('bot-row-manage');
    expect(within(panel).getByRole('button', { name: 'Send a task to ChatGPT' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'Connect a bot to this machine' })).toBeInTheDocument();
    expect(screen.queryByTestId('bot-detail')).toBeNull();
  });
});

describe('how it works with you', () => {
  it('takes the choice of the computer until the bot has its own, and keeps a choice that came too late', async () => {
    habits['machine'] = { choices: { steering: 'now', tracking: null, delegation: null }, revision: 1 };
    show('/bots?bot=mb_ops&view=home');
    const form = await screen.findByRole('form', { name: 'For Ops' });
    const steering = within(form).getByLabelText('What you write while the bot works');
    expect(within(form).getByRole('option', { name: 'As for all bots: goes into the turn that runs' })).toBeInTheDocument();
    fireEvent.change(steering, { target: { value: 'wait' } });
    habits['mb_ops'] = { choices: { steering: null, tracking: false, delegation: null }, revision: 5 };
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('changed on another screen');
    expect(steering).toHaveValue('wait');
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(habits['mb_ops']).toMatchObject({ choices: { steering: 'wait' }, revision: 6 }));
  });

  it('puts a message into the running turn only where the person chose that', async () => {
    messages = [{ id: 'm1', seq: 1, from: 'person', author: null, mine: true, text: 'First', files: [], status: 'running', code: null, attempt: 0, at: AT }];
    const sendIn = async () => {
      posts = [];
      show('/bots?bot=mb_ops&chat=mbc_fix');
      await screen.findByText('First');
      await waitFor(() => expect(client.getQueryData(['managed-bot-habits', 'mb_ops'])).toBeDefined());
      fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'And this' } });
      fireEvent.submit(screen.getByRole('form', { name: 'Write to Ops' }));
      await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue(''));
      return posts.filter(({ body }) => body['action'] === 'steer').map(({ path, body }) => [path, body['message']]);
    };
    expect(await sendIn()).toEqual([]);
    habits['mb_ops'] = { choices: { ...NO_MANAGED_BOT_HABIT_CHOICES, steering: 'now' }, revision: 1 };
    expect(await sendIn()).toEqual([['/api/managed-bots/chats/mbc_fix/state', 'mbm_new']]);
  });
});
