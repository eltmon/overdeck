/** PAN-8188 WI-3: the chats with managed bots, against a small in-memory `/api/managed-bots/chats`. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { ManagedBotChatAction, ManagedBotChatMessage, ManagedBotChatView, ManagedBotEntry } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
vi.mock('../../../lib/firstVisitSession', () => ({ firstVisitSession: vi.fn(async () => undefined) }));

import type { Conversation } from '../../CommandDeck/conversation-types';
import { DialogProvider } from '../../DialogProvider';
import { AskBotDialogHost, BotMenuItems } from '../chats-ask';
import { ManagedBotHomeRows } from '../chats-home-rows';
import { InboxManagedBotChats } from '../chats-inbox';
import { useChatDrafts } from '../surfaces-drafts';
import { SaveConversationAsBot } from '../chats-save';
import { UNREACHABLE } from '../managedBotsApi';

const RUNTIME = { harness: 'claude-code' as const, model: 'claude-sonnet-5-6', effort: 'high' as const };
const AT = '2026-12-31T12:00:00.000Z';
const bot = (id: string, name: string, over: Partial<ManagedBotEntry> = {}): ManagedBotEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: RUNTIME, projects: ['overdeck'], skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0, ...over,
});
const chat = (id: string, botId: string, title: string, over: Partial<ManagedBotChatView> = {}): ManagedBotChatView => ({
  id, botId, kind: 'side', title, projectKey: null, runtime: RUNTIME, mine: true, closedAt: null, unread: 0, lastMessageAt: AT, adoptedConversation: null, session: null, revision: 1, ...over,
});

let bots: ManagedBotEntry[];
let chats: ManagedBotChatView[];
let messages: Record<string, ManagedBotChatMessage[]>;
let posts: { path: string; body: any }[];
let down: boolean;
/** The server stores the next message, but its answer gets lost. */
let loseAnswer: boolean;
let operations: Map<string, ManagedBotChatMessage>;
let adoption: { status: number; body: object };

const say = (chatId: string, text: string, over: Partial<ManagedBotChatMessage> = {}): ManagedBotChatMessage => {
  const list = (messages[chatId] ??= []);
  const message: ManagedBotChatMessage = { id: `mbm_${chatId}_${list.length + 1}`, seq: list.length + 1, from: 'person', author: 'You', mine: true, text, files: [], status: 'waiting', code: null, attempt: 0, at: AT, ...over };
  list.push(message);
  return message;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const url = new URL(String(input), 'http://localhost');
  const [, , , second, third, last] = url.pathname.split('/');
  if ((init?.method ?? 'GET') === 'GET') {
    if (url.pathname === '/api/managed-bots') return json({ bots, mayManage: true });
    if (url.pathname === '/api/managed-bots/chats') return json({ chats });
    if (second === 'chats') {
      const found = chats.find(({ id }) => id === third);
      return found ? json({ chat: found, messages: messages[found.id] ?? [], hasMore: false, members: [] }) : json({ error: 'There is no such chat.', code: 'unknown-chat' }, 404);
    }
    if (url.pathname === '/api/conversations') return json([{ id: 1, name: 'conv-1', title: 'Release notes', projectKey: 'overdeck', model: RUNTIME.model, harness: 'claude-code', cwd: '/work', createdAt: AT }]);
    if (url.pathname === '/api/machines') return json({ self: { environmentId: 'env', label: 'Desk' }, links: [], inbound: [] });
    if (url.pathname === '/api/fleet/projects') return json({ combine: true, projects: [{ gitOrigin: null, name: 'overdeck', local: { key: 'overdeck' }, machines: [] }] });
    if (url.pathname === '/api/settings/available-models') return json({ anthropic: [{ id: RUNTIME.model, name: 'Claude Sonnet 5.6', costPer1MTokens: 6 }] });
    return json({ error: `no route ${url.pathname}` }, 404);
  }
  const body = JSON.parse(String(init?.body));
  if (url.pathname === '/api/managed-bots/preview') return json({ preview: { host: { id: 'env', label: 'Desk', local: true }, handle: 'x', runtime: RUNTIME, projects: body.bot.projects, skills: [] } });
  posts.push({ path: url.pathname, body });
  if (url.pathname === '/api/managed-bots') {
    const made = bot('mb_new', body.bot.name);
    bots.push(made);
    return json({ bot: made }, 201);
  }
  if (last === 'preview-adoption') return json({ preview: { conversation: body.conversation, title: 'Release notes', projectKey: 'overdeck', folder: '/work', runtime: RUNTIME, running: true, token: 'tok' } });
  if (last === 'adopt') return json(adoption.body, adoption.status);
  if (third === 'chats') {
    const key = body.kind === 'home' ? `${second}-home` : `side-${body.thread ?? body.operationId}`;
    if (!chats.some(({ id }) => id === key)) chats.push(chat(key, second!, body.title ?? 'New chat', { kind: body.kind, projectKey: body.project ?? null }));
    return json({ chat: chats.find(({ id }) => id === key) }, 201);
  }
  if (last === 'files') return json({ file: { id: `mbf_${body.name}`, name: body.name, size: 5 } }, 201);
  if (last === 'messages') {
    const stored = operations.get(body.operationId) ?? say(third!, body.text, { files: body.files.map((id: string) => ({ id, name: id.slice(4), size: 5 })) });
    operations.set(body.operationId, stored);
    if (loseAnswer) { loseAnswer = false; throw new TypeError('Failed to fetch'); }
    return json({ message: stored }, 202);
  }
  const action = body as ManagedBotChatAction;
  const change = (patch: Partial<ManagedBotChatView>) => { chats = chats.map((entry) => (entry.id === third ? { ...entry, revision: entry.revision + 1, ...patch } : entry)); };
  if (action.action === 'close') change({ closedAt: AT });
  if (action.action === 'reopen') change({ closedAt: null });
  if (action.action === 'rename') change({ title: action.title });
  if (action.action === 'seen') change({ unread: 0 });
  if ('message' in action) {
    const next = { cancel: 'cancelled', retry: 'waiting', steer: 'running', interrupt: 'cancelled' } as const;
    messages[third!] = messages[third!]!.map((entry) => (entry.id === action.message ? { ...entry, status: next[action.action], code: null } : entry));
    return json({ message: messages[third!]!.find(({ id }) => id === action.message) });
  }
  return json({ chat: chats.find(({ id }) => id === third) });
}

let client: QueryClient;
function show(ui = <InboxManagedBotChats />, address = '/bots?bot=mb_ops') {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
/** What the next poll shows. */
const poll = () => act(async () => { await client.refetchQueries(); });
const list = () => screen.getByRole('navigation', { name: 'Chats' });
const thread = () => screen.getByRole('region', { name: 'Chat' });
const actions = () => posts.filter(({ path }) => path.endsWith('/state')).map(({ body }) => body).filter(({ action }) => action !== 'seen');

beforeEach(() => {
  localStorage.clear();
  useChatDrafts.setState({ drafts: {} });
  bots = [bot('mb_ops', 'Ops'), bot('mb_docs', 'Docs', { hostLabel: 'Laptop', availability: 'unavailable', projects: ['overdeck', 'site'] })];
  chats = [chat('ops-home', 'mb_ops', 'Ops', { kind: 'home' }), chat('ops-a', 'mb_ops', 'Check the changelog', { lastMessageAt: '2026-12-31T13:00:00.000Z' }), chat('ops-b', 'mb_ops', 'Old question', { closedAt: AT })];
  messages = {};
  posts = [];
  down = false;
  loseAnswer = false;
  operations = new Map();
  adoption = { status: 201, body: { chat: chat('new-home', 'mb_new', 'New', { kind: 'home' }) } };
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('inbox.ac1', () => {
  it('opens a chat with the keyboard and goes back to it after a switch to another bot', async () => {
    say('ops-a', 'Look at the links', { status: 'answered' });
    show();
    const home = await screen.findByRole('button', { name: 'Home' });
    expect(home.getAttribute('aria-current')).toBe('true');
    home.focus();
    fireEvent.keyDown(home, { key: 'ArrowDown' });
    const row = within(list()).getByRole('button', { name: 'Check the changelog' });
    expect(document.activeElement).toBe(row);
    // Enter on a button is a click.
    fireEvent.click(row);
    expect(await within(thread()).findByText('Look at the links')).toBeTruthy();
    expect(window.location.search).toBe('?bot=mb_ops&chat=ops-a');

    fireEvent.change(screen.getByRole('combobox', { name: 'Bot' }), { target: { value: 'mb_docs' } });
    expect(await within(thread()).findByRole('heading', { name: 'Docs: Home' })).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Bot' }), { target: { value: 'mb_ops' } });
    expect(await within(thread()).findByRole('heading', { name: 'Check the changelog' })).toBeTruthy();
    expect(within(thread()).getByText('Look at the links')).toBeTruthy();
  });

  it('keeps the messages of a chat it closes, and opens it again', async () => {
    say('ops-a', 'Look at the links', { status: 'answered' });
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    fireEvent.click(await screen.findByRole('button', { name: 'Close chat' }));
    expect(await screen.findByText(/This chat is closed/)).toBeTruthy();
    expect(within(thread()).getByText('Look at the links')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(within(await within(list()).findByRole('list', { name: 'Closed' })).getByRole('button', { name: 'Check the changelog' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open again' }));
    expect(await screen.findByRole('textbox', { name: 'Message' })).toBeTruthy();
    expect(actions()).toEqual([{ action: 'close', revision: 1 }, { action: 'reopen', revision: 2 }]);
  });

  it('renames a side chat, finds chats by name, and offers neither for Home', async () => {
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const field = screen.getByRole('textbox', { name: 'Name of the chat' });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: 'Links' } });
    fireEvent.submit(field.closest('form')!);
    expect(await within(list()).findByRole('button', { name: 'Links' })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search chats' }), { target: { value: 'old' } });
    expect(within(list()).queryByRole('button', { name: 'Links' })).toBeNull();
    fireEvent.click(within(list()).getByRole('button', { name: 'Old question' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search chats' }), { target: { value: '' } });
    fireEvent.click(within(list()).getByRole('button', { name: 'Home' }));
    expect(await screen.findByText(/only you see this chat/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close chat' })).toBeNull();
  });
});

describe('inbox.ac2', () => {
  it('says so when the chat is to have no project, because the server would else take the only one of the bot', async () => {
    chats = [];
    show(undefined, '/bots?bot=mb_ops&chat=home');
    const field = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(field, { target: { value: 'Hello' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await screen.findByRole('button', { name: 'Cancel: Hello' });
    expect(posts[0]!.body).toEqual({ kind: 'home', project: null });
  });

  it('shows a message for an offline computer as pending, and cancels it', async () => {
    show(undefined, '/bots?bot=mb_docs&chat=home');
    const field = await screen.findByRole('textbox', { name: 'Message' });
    // Looking at a bot makes no chat.
    expect(posts).toEqual([]);
    fireEvent.change(screen.getByRole('combobox', { name: 'Project of this chat' }), { target: { value: 'site' } });
    fireEvent.change(field, { target: { value: 'Update the guide' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(await screen.findByRole('button', { name: 'Cancel: Update the guide' })).toBeTruthy();
    expect(posts.map(({ path }) => path)).toEqual(['/api/managed-bots/mb_docs/chats', '/api/managed-bots/chats/mb_docs-home/messages']);
    expect(posts[0]!.body).toEqual({ kind: 'home', project: 'site' });
    messages['mb_docs-home']![0] = { ...messages['mb_docs-home']![0]!, code: 'host-offline' };
    await poll();
    expect(await screen.findByText('Waiting for Laptop. It is offline. The message goes out once it is back.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel: Update the guide' }));
    expect(await screen.findByText('Cancelled. The bot never got it.')).toBeTruthy();
    expect(actions()).toEqual([{ action: 'cancel', message: 'mbm_mb_docs-home_1' }]);
  });

  it('keeps the text when Overdeck does not answer, and stores it once on the second try', async () => {
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    fireEvent.change(field, { target: { value: 'Look again' } });
    loseAnswer = true;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toBe(UNREACHABLE);
    expect(field.value).toBe('Look again');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(field.value).toBe(''));
    expect(messages['ops-a']).toHaveLength(1);
  });

  it('keeps what it showed when Overdeck goes away, and says that it may be old', async () => {
    say('ops-a', 'Look at the links', { status: 'answered' });
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    await screen.findByText('Look at the links');
    down = true;
    await poll();
    expect(screen.getByText('Look at the links')).toBeTruthy();
    expect(await screen.findByText(/^These chats may be old\./)).toBeTruthy();
    expect(await screen.findByText(/^This chat may be old\./)).toBeTruthy();
  });
});

describe('what a person must not lose', () => {
  it('keeps a half-written message over a visit to another page', async () => {
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    const field = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(field, { target: { value: 'Half a thou' } });
    fireEvent.drop(field.closest('form')!, { dataTransfer: { types: ['Files'], files: [new File(['Heron'], 'notes.txt')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Manage bots' }));
    expect(window.location.search).toBe('');
    cleanup();
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' })).value).toBe('Half a thou');
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeTruthy();
  });

  it('names the limit and the files it did not take', async () => {
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    const form = (await screen.findByRole('textbox', { name: 'Message' })).closest('form')!;
    const files = [1, 2, 3, 4, 5, 6].map((number) => new File(['x'], `${number}.txt`));
    fireEvent.drop(form, { dataTransfer: { types: ['Files'], files } });
    expect(screen.getByRole('alert').textContent).toBe('One message takes up to 5 files. Not added: 6.txt');
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1.txt' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the keyboard', () => {
  const pressed = async (name: string | RegExp) => {
    const button = await screen.findByRole('button', { name });
    button.focus();
    fireEvent.click(button);
  };

  it('is in the message field after Cancel and Stop', async () => {
    say('ops-a', 'One', { status: 'running' });
    say('ops-a', 'Two');
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    for (const name of ['Cancel: Two', 'Stop: One']) {
      await pressed(name);
      await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' })));
    }
  });

  it('is on the title after Rename, saved or left', async () => {
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    const field = () => screen.getByRole('textbox', { name: 'Name of the chat' });
    await pressed('Rename');
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Check the changelog' }));
    await pressed('Rename');
    fireEvent.click(within(field().closest('form')!).getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Check the changelog' }));
    expect(actions()).toEqual([]);
    await pressed('Rename');
    fireEvent.change(field(), { target: { value: 'Links' } });
    fireEvent.submit(field().closest('form')!);
    await waitFor(() => expect(document.activeElement).toBe(within(thread()).getByRole('heading', { name: 'Links' })));
  });

  it('is in the message field when a person comes from another page', async () => {
    show(undefined, '/bots?bot=mb_ops');
    const field = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(document.activeElement).toBe(field));
  });
});

describe('the state of a message', () => {
  it('does not promise that the bot never got a message that was given to it before', async () => {
    say('ops-a', 'Once', { status: 'unknown', code: 'cannot-tell', attempt: 1 });
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel: Once' }));
    expect(await screen.findByText('Cancelled. The bot may have got it.')).toBeTruthy();
  });

  it('tells a queued message from one in the current turn, and sends it now on request', async () => {
    say('ops-a', 'One', { status: 'running' });
    say('ops-a', 'Two');
    say('ops-a', 'Three', { code: 'quota' });
    say('ops-a', 'Four', { status: 'failed', code: 'session-lost', attempt: 2 });
    say('ops-a', 'Five', { status: 'unknown', code: 'cannot-tell', attempt: 1 });
    show(undefined, '/bots?bot=mb_ops&chat=ops-a');
    expect(await screen.findByText('Queued. It goes to the bot after this answer.')).toBeTruthy();
    expect(screen.getByText('Waiting. The account is at its usage limit. It goes on by itself.')).toBeTruthy();
    expect(screen.getByText(/^Failed\. The session of the bot is gone/)).toBeTruthy();
    expect(screen.getByText(/the bot may do it twice/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send now: Two' }));
    expect(await screen.findByText('Added to the current turn')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send again: Four' }));
    await waitFor(() => expect(actions()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Stop: One' }));
    await waitFor(() => expect(actions()).toEqual([
      { action: 'steer', message: 'mbm_ops-a_2' }, { action: 'retry', message: 'mbm_ops-a_4', attempt: 2 }, { action: 'interrupt', message: 'mbm_ops-a_1' },
    ]));
  });

  it('marks a chat with news, and reads it when it is open', async () => {
    chats[1] = { ...chats[1]!, unread: 1 };
    say('ops-a', 'It is ready', { from: 'bot', author: null, mine: false, status: null });
    show(undefined, '/bots?bot=mb_ops&chat=home');
    fireEvent.click(await within(list()).findByRole('button', { name: /^Unread\.\s*Check the changelog$/ }));
    await waitFor(() => expect(posts.map(({ body }) => body)).toContainEqual({ action: 'seen', seq: 1 }));
    expect(await within(list()).findByRole('button', { name: 'Check the changelog' })).toBeTruthy();
  });
});

describe('a new chat', () => {
  it('takes dropped files along, and does not send them twice', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
    const field = await screen.findByRole('textbox', { name: 'Message' });
    expect(document.activeElement).toBe(field);
    fireEvent.drop(field.closest('form')!, { dataTransfer: { types: ['Files'], files: [new File(['Heron'], 'notes.txt', { type: 'text/plain' })] } });
    expect(await screen.findByRole('button', { name: 'Remove notes.txt' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Write what the bot should do with the files.');
    fireEvent.change(field, { target: { value: 'Read this' } });
    loseAnswer = true;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(UNREACHABLE));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const link = await screen.findByRole('link', { name: 'notes.txt' });
    expect(link.getAttribute('href')).toBe('/api/managed-bots/files/mbf_notes.txt');
    expect(posts.filter(({ path }) => path.endsWith('/files'))).toHaveLength(1);
    expect(posts.find(({ path }) => path.endsWith('/files'))!.body).toEqual({ name: 'notes.txt', type: 'text/plain', contentBase64: btoa('Heron') });
    expect(chats.filter(({ id }) => id.startsWith('side-'))).toHaveLength(1);
    expect(window.location.search).toContain('chat=side-');
  });

  it('is another one each time, also in one visit', async () => {
    show();
    for (const [index, text] of ['First', 'Second'].entries()) {
      // The first match is the button above the list; a row can have the same name.
      fireEvent.click((await screen.findAllByRole('button', { name: 'New chat' }))[0]!);
      await waitFor(() => expect(window.location.search).toContain('chat=new'));
      const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
      expect(field.value).toBe('');
      fireEvent.change(field, { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(chats.filter(({ id }) => id.startsWith('side-'))).toHaveLength(index + 1));
      await waitFor(() => expect(window.location.search).toContain('chat=side-'));
    }
  });

  it('says so when there is no bot, and when the chats cannot be read', async () => {
    bots = [];
    show(undefined, '/bots?bot=mb_gone');
    expect(await screen.findByText('No bots yet. Create one under Manage bots.')).toBeTruthy();
    cleanup();
    down = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toBe(`Could not load the chats. ${UNREACHABLE}`);
  });
});

describe('bots in the rest of the page', () => {
  const conversation = { id: 1, name: 'conv-1', title: 'Release notes', projectKey: 'overdeck', model: RUNTIME.model, harness: 'claude-code', claudeSessionId: 's' } as Conversation;

  it('shows the Home of each bot with its news, and nothing without a bot', async () => {
    chats[0] = { ...chats[0]!, unread: 2 };
    show(<ManagedBotHomeRows />, '/');
    const row = await screen.findByRole('button', { name: /^Ops/ });
    await waitFor(() => expect(row.textContent).toContain('Unread'));
    fireEvent.click(row);
    expect(window.location.pathname + window.location.search).toBe('/bots?bot=mb_ops&chat=home');
    cleanup();
    bots = [];
    show(<ManagedBotHomeRows />, '/');
    await poll();
    expect(screen.queryByTestId('bot-home-rows')).toBeNull();
  });

  it('asks a bot only with the text of the dialog, in a chat of its own for this conversation', async () => {
    show(<><BotMenuItems conversation={conversation} onDone={() => undefined} /><AskBotDialogHost /></>, '/');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Ask a bot…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ask a bot' });
    fireEvent.change(await within(dialog).findByRole('textbox', { name: 'Message' }), { target: { value: 'Is the changelog right?' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ask' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts.map(({ path, body }) => [path, body])).toEqual([
      ['/api/managed-bots/mb_ops/chats', { kind: 'side', thread: 'mention:conv-1', project: 'overdeck', title: 'Release notes' }],
      ['/api/managed-bots/chats/side-mention:conv-1/messages', { text: 'Is the changelog right?', files: [], operationId: expect.any(String) }],
    ]);
  });

  it('says that the message waits when the computer of the bot is off', async () => {
    const said = vi.spyOn(toast, 'success').mockReturnValue('1');
    show(<><BotMenuItems conversation={conversation} onDone={() => undefined} /><AskBotDialogHost /></>, '/');
    for (const [id, words] of [['mb_docs', 'Your message to Docs is saved. It goes out when Laptop is back.'], ['mb_ops', 'Ops has your message.']] as const) {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Ask a bot…' }));
      const dialog = await screen.findByRole('dialog', { name: 'Ask a bot' });
      const choice = await within(dialog).findByRole('combobox', { name: 'Bot' });
      expect(within(choice).getAllByRole('option').map(({ textContent }) => textContent)).toEqual(['Ops · Desk', 'Docs · Laptop (offline)']);
      fireEvent.change(choice, { target: { value: id } });
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Message' }), { target: { value: 'Update the guide' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Ask' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(said.mock.lastCall?.[0]).toBe(words);
    }
  });

  it('leads to the Bots page when there is no bot to ask', async () => {
    bots = [];
    show(<><BotMenuItems conversation={conversation} onDone={() => undefined} /><AskBotDialogHost /></>, '/');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Ask a bot…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open the Bots page' }));
    expect(window.location.pathname).toBe('/bots');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('makes a bot of a conversation, and takes it over only after a yes', async () => {
    show(<SaveConversationAsBot name="conv-1" />, '/bots?save=conv-1');
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Name' })).value).toBe('Release notes');
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create bot' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }));
    const question = await screen.findByRole('alertdialog');
    expect(question.textContent).toContain('It works in /work (overdeck). The conversation stops now');
    // A second Enter after "Create bot" must not stop it.
    await waitFor(() => expect(document.activeElement).toBe(within(question).getByRole('button', { name: 'Cancel' })));
    expect(posts.some(({ path }) => path.endsWith('/adopt'))).toBe(false);
    adoption = { status: 409, body: { error: 'The conversation or the bot has changed since you looked. Look again.', code: 'changed' } };
    fireEvent.click(within(question).getByRole('button', { name: 'Make it the Home' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Release notes is saved, but it cannot go on with this conversation. The conversation or the bot has changed');
    expect(posts.at(-1)).toEqual({ path: '/api/managed-bots/mb_new/chats/adopt', body: { conversation: 'conv-1', token: 'tok', kind: 'home' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open Release notes' }));
    expect(window.location.search).toBe('?bot=mb_new&chat=home');
  });
});
