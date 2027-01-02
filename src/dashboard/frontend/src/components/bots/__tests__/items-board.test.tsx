/** PAN-8190 WI-3: what the managed bots promised to do, against a small in-memory server. The rows of "Needs you" are the real ones. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentQuestion, countNeedsYou, type ManagedBotEntry, type ManagedBotItem, type ManagedBotItemEvent, type ManagedBotItemSummary } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { useNeedsYouItems } from '../../../lib/selectors/needsYou';
import { DialogProvider } from '../../DialogProvider';
import { MobileNeedsYou } from '../../mobile/MobileNeedsYou';
import { InboxManagedBotChats } from '../chats-inbox';
import { BoardManagedBotItems, HandedManagedBotItems } from '../items-board';
import { useItemDrafts } from '../surfaces-drafts';
import { UNREACHABLE } from '../managedBotsApi';

const AT = '2026-12-31T12:00:00.000Z';
const HEAD = '4f1c2ab'.padEnd(40, '0');
const RUNTIME = { harness: 'claude-code' as const, model: 'claude-sonnet-5-6', effort: 'high' as const };
const bot = (id: string, name: string): ManagedBotEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: RUNTIME, projects: ['site'], skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0,
});
const item = (id: string, title: string, over: Partial<ManagedBotItem> = {}): ManagedBotItem => ({
  detail: 'full', id, botId: 'mb_ops', botName: 'Ops', title, state: 'planned', version: 1, urgent: false, dueAt: null, projectKey: 'site', owner: { kind: 'member', id: 'org/ada', label: 'Ada' }, mine: false,
  assignee: { kind: 'bot', id: 'mb_ops', name: 'Ops' }, chat: null, thread: null, event: null, issue: null, pullRequest: null, workers: [], evidence: [], destinations: [],
  wait: null, decision: null, dependencies: [], undelivered: null, createdAt: AT, updatedAt: AT, ...over,
});
const PULL_REQUEST = { repository: 'example/site', number: 7, url: 'https://github.com/example/site/pull/7', head: HEAD, state: 'open' as const, currentHead: HEAD, checks: 'pending' as const, superseded: false };
const DEPENDS = { kind: 'pull-request' as const, ref: 'example/site#7', state: 'open, checks pending' };
const QUESTION: AgentQuestion = {
  id: 'q-1', title: 'Which day should it go out?', context: 'Finance closes the books on Thursday.', choices: [{ label: 'Friday', effect: 'It has all the numbers.' }, { label: 'Monday', effect: 'People read it early.' }],
  recommended: null, careful: false, allowFreeAnswer: false, link: null, askerKind: 'conversation', askerId: 'mbot-1', askerLabel: 'Ops', askerEnded: false, issueId: null, askedAt: AT, status: 'open', answer: null, lastError: null,
} as unknown as AgentQuestion;
const { title, context, choices, recommended, allowFreeAnswer } = QUESTION;
const ASKS = { state: 'needs-you' as const, decision: { kind: 'question' as const, id: 'q-1', title, context, choices, recommended, allowFreeAnswer, yours: true }, dependencies: [{ kind: 'question' as const, ref: 'q-1', state: 'waits for the operator' }] };
const CONSENT = { state: 'needs-you' as const, decision: { kind: 'consent' as const, id: 'mbe_1', action: 'pull-request.merge', expiresAt: AT, yours: true }, dependencies: [{ kind: 'consent' as const, ref: 'mbe_1', state: 'waits for the operator' }] };

let bots: ManagedBotEntry[];
let items: Array<ManagedBotItem | ManagedBotItemSummary>;
let questions: AgentQuestion[];
let history: ManagedBotItemEvent[];
let posts: { path: string; body: any }[];
let waiting: object[];
let mayManage: boolean;
let down: boolean;
let refusal: { status: number; body: object } | null;
let loseAnswer: boolean;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const { pathname } = new URL(String(input), 'http://localhost');
  const id = pathname.split('/')[4];
  if ((init?.method ?? 'GET') === 'GET') {
    if (pathname === '/api/managed-bots') return json({ bots, mayManage });
    if (pathname === '/api/managed-bots/items') return json({ items });
    if (pathname.startsWith('/api/managed-bots/items/')) return json({ item: items.find((entry) => entry.id === id), history });
    if (pathname === '/api/managed-bots/authority') return json({ bots: [], waiting, grants: [], receipts: [], mayAdminister: true });
    if (pathname === '/api/managed-bots/chats') return json({ chats: [CHAT] });
    if (pathname === `/api/managed-bots/chats/${CHAT.id}`) return json({ chat: CHAT, messages: [MESSAGE], hasMore: false, members: [] });
    if (pathname === '/api/questions') return json({ questions, endedIds: [] });
    return json({ error: `no route ${pathname}` }, 404);
  }
  const body = JSON.parse(String(init?.body));
  posts.push({ path: pathname, body });
  if (loseAnswer) { loseAnswer = false; throw new TypeError('Failed to fetch'); }
  if (refusal) return json(refusal.body, refusal.status);
  const patch = (change: Partial<ManagedBotItem>) => { items = items.map((entry) => (entry.id === id && entry.detail === 'full' ? { ...entry, version: entry.version + 1, ...change } : entry)); };
  if (pathname === '/api/questions/q-1/answer') {
    questions = [];
    items = items.map((entry) => (entry.detail === 'full' && entry.decision?.id === 'q-1' ? { ...entry, state: 'working', decision: null, dependencies: [] } : entry));
    return json({ id: 'q-1', status: 'received' });
  }
  if (pathname.endsWith('/change')) return json({ item: items.find((entry) => entry.id === id) });
  if (pathname.startsWith('/api/managed-bots/items/')) {
    if (body.action === 'cancel') patch({ state: 'canceled', dependencies: [], decision: null });
    if (body.action === 'done') patch({ state: 'done', dependencies: [] });
    if (body.action === 'assign') patch({ assignee: body.to.kind === 'bot' ? { kind: 'bot', id: body.to.id, name: bots.find((entry) => entry.id === body.to.id)!.name } : { kind: 'operator' } });
    return json({ item: items.find((entry) => entry.id === id) });
  }
  const on = body.action === 'items-on';
  bots = bots.map(({ itemsOff: _off, ...entry }) => (pathname.includes(entry.id) && !on ? { ...entry, itemsOff: true } : entry));
  return json({ bot: bots.find((entry) => pathname.includes(entry.id)) });
}
const CHAT = { id: 'mbc_1', botId: 'mb_ops', kind: 'side', title: 'March report', projectKey: null, runtime: RUNTIME, mine: true, closedAt: null, unread: 0, lastMessageAt: AT, adoptedConversation: null, session: null, revision: 1 };
const MESSAGE = { id: 'mbm_1', seq: 1, from: 'person', author: 'You', mine: true, text: 'Please send it', files: [], status: 'waiting', code: 'quota', attempt: 0, at: AT };

let client: QueryClient;
function show(ui = <BoardManagedBotItems />, address = '/bots?view=items') {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
const poll = () => act(async () => { await client.refetchQueries(); });
const section = (name: string) => screen.findByRole('region', { name });
const more = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: `More: ${name}` }));

beforeEach(() => {
  useItemDrafts.setState({ drafts: {} });
  bots = [bot('mb_ops', 'Ops'), bot('mb_docs', 'Docs')];
  items = []; questions = []; posts = []; waiting = []; mayManage = true; down = false; refusal = null; loseAnswer = false;
  history = [{ seq: 1, version: 1, action: 'create', from: null, to: 'planned', by: 'Ops', text: null, at: AT }];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function DesktopCount() {
  return <output aria-label="Desktop count">{countNeedsYou(useNeedsYouItems())}</output>;
}

describe('board.ac1', () => {
  it('shows what an item waits for, why, until when, and what is not over', async () => {
    items = [item('mbi_1', 'Update the page', {
      state: 'waiting', urgent: true, pullRequest: PULL_REQUEST, dependencies: [DEPENDS],
      wait: { reason: 'CI has to pass first', on: { kind: 'pull-request' }, since: AT, checkAt: '2027-01-03T12:00:00.000Z' },
    }), item('mbi_2', 'Later')];
    show();
    const row = within(await section('Waiting')).getByTestId('bot-item');
    expect(within(row).getByTestId('bot-item-wait').textContent).toMatch(/^Waits for the pull request example\/site#7 at commit 4f1c2ab: CI has to pass first\. Overdeck wakes the bot at .*2027.* at the latest\.$/);
    expect(within(row).getByTestId('bot-item-dependencies').textContent).toBe('Not over yet: Pull request example/site#7, open, checks pending');
    expect(within(row).getByText('Urgent')).toBeTruthy();
    expect(within(row).getByText(/^Ops has it · for Ada · site · changed /)).toBeTruthy();
    expect(within(await section('Planned')).queryByTestId('bot-item-wait')).toBeNull();
  });

  it('takes a question away from the desktop and the phone with one answer', async () => {
    questions = [QUESTION];
    items = [item('mbi_1', 'Send the report', ASKS)];
    show(<><DesktopCount /><BoardManagedBotItems /><MobileNeedsYou subjectId={null} /></>);
    const board = within(screen.getByTestId('bot-items'));
    await waitFor(() => expect(screen.getByLabelText('Desktop count').textContent).toBe('1'));
    expect(screen.getByTestId('mobile-needs-you-count').textContent).toMatch(/^1 /);
    expect(screen.getByTestId('agent-question-card')).toBeTruthy();
    fireEvent.click(within(board.getByRole('group', { name: 'Which day should it go out?' })).getByRole('button', { name: /^Friday/ }));

    await waitFor(() => expect(screen.getByLabelText('Desktop count').textContent).toBe('0'));
    expect(screen.queryByTestId('mobile-needs-you-count')).toBeNull();
    expect(screen.queryByTestId('agent-question-card')).toBeNull();
    expect(within(await section('Working')).getByText('Send the report')).toBeTruthy();
    expect(posts).toEqual([{ path: '/api/questions/q-1/answer', body: { answer: 'Friday' } }]);
  });
});

describe('board.ac2', () => {
  it('cancels only the item: its pull request stays open and its approval stays', async () => {
    items = [item('mbi_1', 'Merge the fix', { ...CONSENT, pullRequest: PULL_REQUEST, dependencies: [...CONSENT.dependencies, DEPENDS] })];
    show();
    await more('Merge the fix');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel item: Merge the fix' }));
    expect(screen.getByText(/example\/site#7 stays open\. An approval that waits still has to be decided\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the item' }));
    const row = await section('Canceled');
    expect(await screen.findByText('“Merge the fix” is canceled. example/site#7 stays open.')).toBeTruthy();
    // The row moved to another list and is still open.
    expect(within(row).getByRole('button', { name: 'Less: Merge the fix' }).getAttribute('aria-expanded')).toBe('true');
    expect(within(row).getByText(/open, commit 4f1c2ab, checks pending/)).toBeTruthy();
    expect(row.textContent).not.toContain('merged');
    expect(posts.map(({ path, body }) => [path, body.action, body.version])).toEqual([['/api/managed-bots/items/mbi_1/state', 'cancel', 1]]);
  });

  it('closes the row with “Less”, also while a form is open in it', async () => {
    items = [item('mbi_1', 'Merge the fix', CONSENT)];
    show();
    await more('Merge the fix');
    fireEvent.click(screen.getByRole('button', { name: /^Write/ }));
    const toggle = screen.getByRole('button', { name: 'Less: Merge the fix' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle).toHaveAccessibleName('More: Merge the fix');
    expect(screen.queryByRole('button', { name: /^Write/ })).toBeNull();
  });

  it('switches off new items for one bot and leaves its items as they are', async () => {
    items = [item('mbi_1', 'Merge the fix', CONSENT)];
    show();
    const ops = await screen.findByRole('checkbox', { name: 'Ops' });
    fireEvent.click(ops);
    expect(await screen.findByText('Ops adds no new items. Its chats and its approvals stay as they are.')).toBeTruthy();
    expect((ops as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: 'Docs' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('bot-item-consent')).toBeTruthy();
    expect(posts).toEqual([{ path: '/api/managed-bots/mb_ops/state', body: { action: 'items-off', revision: 1, operationId: expect.any(String) } }]);
  });

  it('keeps the receipt of a message and the approval in the chat of a bot without items', async () => {
    bots[0] = { ...bots[0]!, itemsOff: true };
    const effect = { id: 'mbe_1', jobId: 'mbj_1', botId: 'mb_ops', hostId: 'env', action: 'pull-request.merge', resource: 'example/site#7', args: '{}', revision: HEAD, status: 'waiting', code: null, digest: 'd', createdAt: AT, expiresAt: AT };
    const entry = { effect, hostLabel: 'Desk', projectKey: 'site', principal: { kind: 'operator', id: 'env', label: 'You' }, source: 'dashboard', chain: [{ jobId: 'mbj_1', botId: 'mb_ops', botName: 'Ops' }], tool: null, grant: null };
    waiting = [{ ...entry, chatId: 'mbc_1' }, { ...entry, effect: { ...effect, id: 'mbe_2', resource: 'example/other#8' }, chatId: 'mbc_2' }];
    show(<InboxManagedBotChats />, '/bots?bot=mb_ops&chat=mbc_1');
    const prompt = await screen.findByRole('list', { name: 'Waiting for your approval' });
    expect(prompt.textContent).toContain('Ops needs your approval: pull-request.merge on example/site#7');
    expect(prompt.textContent).not.toContain('example/other#8');
    expect(screen.getByText(/The account is at its usage limit\./)).toBeTruthy();
    fireEvent.click(within(prompt).getByRole('button', { name: 'Look and decide: pull-request.merge' }));
    expect(window.location.search).toBe('?view=approvals&step=mbe_1');
  });
});

it('tells an approval from a question, and offers no answer to it', async () => {
  items = [item('mbi_1', 'Merge the fix', CONSENT)];
  show();
  const consent = await screen.findByTestId('bot-item-consent');
  expect(consent.textContent).toContain('Approval: Ops wants to do pull-request.merge');
  expect(consent.textContent).toContain('An answer or a comment here does not allow it.');
  expect(within(screen.getByTestId('bot-item')).queryByRole('group')).toBeNull();
  expect(screen.queryByTestId('bot-item-dependencies')).toBeNull();
  fireEvent.click(within(consent).getByRole('button', { name: 'Look and decide: pull-request.merge' }));
  expect(window.location.search).toBe('?view=approvals&step=mbe_1');
});

it('sends a reply to the bot, keeps a comment here, and hands an item over', async () => {
  items = [item('mbi_1', 'Sort the issues', { issue: { id: 'PAN-12', state: 'changes-requested' }, dependencies: [{ kind: 'issue', ref: 'PAN-12', state: 'changes-requested' }], evidence: ['https://ci.example/run/1', 'javascript:alert(1)'], chat: { id: 'mbc_1', title: 'March report' } })];
  history = [{ seq: 2, version: 1, action: 'comment', from: 'planned', to: 'planned', by: 'Ada', text: 'Half done', at: AT }, ...history];
  show();
  await more('Sort the issues');
  expect(await screen.findByText('Ada commented: Half done')).toBeTruthy();
  // The words of an issue are the same as everywhere.
  expect(screen.getByTestId('bot-item-dependencies').textContent).toBe('Not over yet: Issue PAN-12, Changes requested');
  const evidence = screen.getByRole('list', { name: 'Evidence' });
  expect(within(evidence).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['https://ci.example/run/1']);

  fireEvent.click(screen.getByRole('button', { name: 'Write: Sort the issues' }));
  let form = within(screen.getByRole('form', { name: 'Write about Sort the issues' }));
  expect(document.activeElement).toBe(form.getByRole('textbox'));
  fireEvent.click(form.getByRole('button', { name: 'Send to Ops' }));
  expect(form.getByRole('alert').textContent).toBe('Write something first.');
  fireEvent.change(form.getByRole('textbox'), { target: { value: ' Newest first ' } });
  fireEvent.click(form.getByRole('button', { name: 'Send to Ops' }));
  expect(await screen.findByText('Ops gets it now.')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Less: Sort the issues' }));

  fireEvent.click(screen.getByRole('button', { name: 'Write: Sort the issues' }));
  form = within(screen.getByRole('form', { name: 'Write about Sort the issues' }));
  fireEvent.change(form.getByRole('textbox'), { target: { value: 'For later' } });
  fireEvent.click(form.getByRole('button', { name: 'Add as a comment' }));
  expect(await screen.findByText('Your comment is added. The bot was not told.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Hand over: Sort the issues' }));
  form = within(screen.getByRole('form', { name: 'Hand over Sort the issues' }));
  expect(form.getAllByRole('option').map((option) => option.textContent)).toEqual(['Docs', 'You']);
  fireEvent.click(form.getByRole('button', { name: 'Hand over' }));
  expect(await screen.findByText('Docs has it now, with its links and comments.')).toBeTruthy();
  expect(posts.map(({ path, body: { operationId: _id, ...body } }) => [path.split('/').at(-1), body])).toEqual([
    ['state', { action: 'reply', text: 'Newest first' }], ['change', { action: 'comment', text: 'For later' }], ['state', { action: 'assign', version: 1, to: { kind: 'bot', id: 'mb_docs' } }],
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Open the chat March report' }));
  expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_1');
});

it('asks for a reason before it closes what still depends on something, and repeats a lost change as the same one', async () => {
  items = [item('mbi_1', 'Merge the fix', { pullRequest: PULL_REQUEST, dependencies: [DEPENDS] })];
  show();
  await more('Merge the fix');
  fireEvent.click(screen.getByRole('button', { name: 'Mark done: Merge the fix' }));
  expect(posts).toEqual([]);
  const form = within(screen.getByRole('form', { name: 'Mark Merge the fix done' }));
  fireEvent.change(form.getByRole('textbox'), { target: { value: 'Not needed any more' } });
  loseAnswer = true;
  fireEvent.click(form.getByRole('button', { name: 'Mark done' }));
  expect(await screen.findByText(UNREACHABLE)).toBeTruthy();
  fireEvent.click(form.getByRole('button', { name: 'Mark done' }));
  expect(await section('Done')).toBeTruthy();
  expect(posts.map(({ body }) => body.override)).toEqual(['Not needed any more', 'Not needed any more']);
  expect(new Set(posts.map(({ body }) => body.operationId)).size).toBe(1);
});

it('keeps what somebody writes when the item moves to another list', async () => {
  items = [item('mbi_1', 'Sort the issues', { state: 'waiting' })];
  show();
  await more('Sort the issues');
  fireEvent.click(screen.getByRole('button', { name: 'Write: Sort the issues' }));
  const field = () => within(screen.getByRole('form', { name: 'Write about Sort the issues' })).getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field(), { target: { value: 'Newest first' } });
  items = [item('mbi_1', 'Sort the issues', { state: 'working', version: 2 })];
  await poll();
  await section('Working');
  expect(field().value).toBe('Newest first');
  expect(document.activeElement).toBe(field());
  expect(field().selectionStart).toBe('Newest first'.length);
});

it('starts no second change while one is on its way', async () => {
  items = [item('mbi_1', 'Sort the issues')];
  show();
  await more('Sort the issues');
  fireEvent.click(screen.getByRole('button', { name: 'Write: Sort the issues' }));
  const form = within(screen.getByRole('form', { name: 'Write about Sort the issues' }));
  fireEvent.change(form.getByRole('textbox'), { target: { value: 'One' } });
  fireEvent.click(form.getByRole('button', { name: 'Send to Ops' }));
  fireEvent.change(form.getByRole('textbox'), { target: { value: 'Two' } });
  fireEvent.click(form.getByRole('button', { name: 'Add as a comment' }));
  expect(await screen.findByText('Ops gets it now.')).toBeTruthy();
  expect(posts.map(({ body }) => body.text)).toEqual(['One']);
});

it('asks again who gets the item when the chosen bot cannot have it any more', async () => {
  items = [item('mbi_1', 'Sort the issues')];
  show();
  await more('Sort the issues');
  await screen.findByRole('checkbox', { name: 'Docs' });
  fireEvent.click(screen.getByRole('button', { name: 'Hand over: Sort the issues' }));
  bots[1] = { ...bots[1]!, status: 'paused' };
  await poll();
  const form = within(screen.getByRole('form'));
  expect(await form.findByRole('option', { name: /^Choose again/ })).toBeTruthy();
  fireEvent.click(form.getByRole('button', { name: 'Hand over' }));
  expect(form.getByRole('alert').textContent).toBe('Choose who gets the item.');
  expect(posts).toEqual([]);
  fireEvent.change(form.getByRole('combobox'), { target: { value: 'operator' } });
  fireEvent.click(form.getByRole('button', { name: 'Hand over' }));
  expect(await screen.findByText('You have it now.')).toBeTruthy();
});

it('searches every part, and says why a change was refused', async () => {
  items = [item('mbi_1', 'Merge the fix', { pullRequest: PULL_REQUEST }), item('mbi_2', 'Write to Bo', { owner: { kind: 'member', id: 'org/bo', label: 'Bo\u202Egnp' }, issue: { id: 'PAN-12', state: null } })];
  show();
  const search = await screen.findByRole('searchbox', { name: 'Search items' });
  const titles = () => screen.queryAllByTestId('bot-item').map((row) => within(row).getByRole('heading').textContent);
  for (const [text, found] of [['example/site#7', ['Merge the fix']], ['pan-12', ['Write to Bo']], ['ADA', ['Merge the fix']], ['nothing like it', []]] as const) {
    fireEvent.change(search, { target: { value: text } });
    expect(titles()).toEqual(found);
  }
  expect(screen.getByText('No item matches.')).toBeTruthy();
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.getByText(/for Bo\\u\{202e\}gnp/)).toBeTruthy();

  refusal = { status: 409, body: { code: 'stale-version', error: 'Somebody changed the item.' } };
  await more('Merge the fix');
  fireEvent.click(screen.getByRole('button', { name: 'Go on now: Merge the fix' }));
  expect(await screen.findByText('Somebody changed the item.')).toBeTruthy();
});

it('says when there is nothing, when it cannot load, and when the list may be old', async () => {
  show();
  expect(await screen.findByText(/^No items yet\./)).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Items' }));
  items = [item('mbi_1', 'Merge the fix')];
  await poll();
  down = true;
  await poll();
  expect((await screen.findByRole('alert')).textContent).toContain('These items may be old.');
  expect(screen.getByText('Merge the fix')).toBeTruthy();
  cleanup();
  show();
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the items.');
});

it('shows a person who is not the operator no switch, no early end, and only the summary shared with them', async () => {
  mayManage = false;
  items = [item('mbi_1', 'Merge the fix', { mine: true, dependencies: [DEPENDS], decision: { ...ASKS.decision, yours: false }, state: 'needs-you' }), { detail: 'summary', id: 'mbi_2', botId: 'mb_ops', botName: 'Ops', state: 'done', summary: 'The report is out', updatedAt: AT }];
  show();
  expect(within(await section('Needs the operator')).getByText('It waits for an answer of the operator.')).toBeTruthy();
  await more('Merge the fix');
  expect(screen.queryByRole('button', { name: 'Mark done: Merge the fix' })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(within(await section('Shared with you')).getByText('The report is out')).toBeTruthy();
});

it('shows on the phone what a bot handed to the operator, and nothing that has its own row', async () => {
  items = [item('mbi_1', 'Sign in for me', { state: 'needs-you', assignee: { kind: 'operator' } }), item('mbi_2', 'Send the report', ASKS), item('mbi_3', 'Of another bot', { botId: 'mb_docs', assignee: { kind: 'operator' } })];
  show(<HandedManagedBotItems botId="mb_ops" />, '/m?tab=needs-you');
  await more('Sign in for me');
  expect(screen.getAllByTestId('bot-item')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Hand over: Sign in for me' }));
  fireEvent.click(within(screen.getByRole('form')).getByRole('button', { name: 'Hand over' }));
  expect(await screen.findByText('Ops has it now, with its links and comments.')).toBeTruthy();
  expect(screen.queryAllByTestId('bot-item')).toHaveLength(0);
});
