/** PAN-8340: the bar of a conversation on the phone, its "⋯" sheet and "About this conversation", in the real panel. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { publishConnectionBreaks } from '../../../lib/useConnectionBreak';
import { useSkillsPanelStore } from '../../skills/sessionSkills';
import { MobileConversations } from '../MobileConversations';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
  getTransport: () => ({
    request: () => new Promise(() => {}),
    subscribe: (createStream: (client: unknown) => unknown, listener: (event: unknown) => void) => {
      createStream(new Proxy({}, { get: () => () => ({}) }));
      listener({ kind: 'messages', snapshot: true, messages: stream.messages, workLog: [], streaming: false });
      return vi.fn();
    },
  }),
}));
vi.mock('../../DialogProvider', () => ({ useConfirm: () => vi.fn().mockResolvedValue(true), useAlert: () => vi.fn() }));
// The list of "My questions" lies over the timeline and is drawn by it.
vi.mock('../../chat/MessagesTimeline', async () => {
  const { useConversationQuestions } = await import('../../chat/questions/ConversationQuestions');
  return { MessagesTimeline: () => (useConversationQuestions()?.isOpen ? <p>the questions are open</p> : null) };
});
vi.mock('../../chat/ComposerFooter', () => ({ ComposerFooter: () => null }));
vi.mock('../../DiffWorkerPoolProvider', () => ({ DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../../DiffPanel', () => ({ DiffPanel: () => null }));

const native = globalThis as { __OVERDECK_NATIVE__?: boolean };
const FOLDER = '/home/dev/projects/alpha/workspaces/feature-with-a-long-name';
const at = '2026-12-29T12:00:00.000Z';
const message = (role: 'user' | 'assistant') => ({ id: `m-${role}`, role, text: 'Text', createdAt: new Date().toISOString(), completedAt: role === 'assistant' ? new Date().toISOString() : undefined, sequence: 1 });
const stream = vi.hoisted(() => ({ messages: [] as unknown[] }));
const chat = (extra: object = {}) => ({
  id: 2, name: 'conv-2', title: 'Newest chat', status: 'active', issueId: 'PAN-5', createdAt: at, lastAttachedAt: null, lastActivityAt: at, endedAt: null, tmuxSession: 'conv-2',
  sessionAlive: true, cwd: FOLDER, projectKey: 'alpha', harness: 'claude-code', model: 'claude-opus-5-6', branch: 'feature/long', isWorktree: true, totalCost: 12.4, ...extra,
});
const question = (id: string, isNew: boolean) => ({ id, messageId: id, position: 1, at, label: `Question ${id}`, isNew, answer: { messageId: `a-${id}`, position: 2, at, sentence: 'Yes.' } });

const waits = (id: string) => ({ ...question(id, false), waits: { question: 'Shall I go on?', messageId: `a-${id}`, position: 2, at } });

let answers: Record<string, unknown>;
let posts: string[];
let queries: QueryClient;
const address = () => `${window.location.pathname}${window.location.search}`;

function open(extra: object = {}, onBack = () => {}, id = '2') {
  answers[`/api/conversations/${id}`] = chat(extra);
  window.history.pushState(null, '', `/m?conversation=${id}`);
  queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (conversationId: string) => <QueryClientProvider client={queries}><MobileConversations conversationId={conversationId} onOpen={() => {}} onBack={onBack} /></QueryClientProvider>;
  const view = render(ui(id));
  return { ...view, show: (next: string) => view.rerender(ui(next)) };
}
const more = () => screen.findByRole('button', { name: /^More conversation actions/ });
async function openSheet() {
  fireEvent.click(await more());
  return within(screen.getByRole('dialog', { name: 'This conversation' }));
}
async function openAbout() {
  fireEvent.click((await openSheet()).getByRole('menuitemcheckbox', { name: 'About this conversation' }));
  return within(screen.getByRole('dialog', { name: 'About this conversation' }));
}

beforeEach(() => {
  localStorage.clear();
  stream.messages = [message('user'), { ...message('assistant'), sequence: 2 }];
  posts = [];
  answers = {
    '/api/registered-projects': [{ key: 'alpha', name: 'Alpha', path: '/home/dev/projects/alpha' }],
    '/api/conversations/conv-2/bookmarks': { bookmarks: [] },
    '/api/conversations/conv-2/questions': { complete: true, tracksSeen: true, rows: [] },
    '/api/conversations/conv-2/about': { summary: 'It adds a header.', messageCount: 3, generatedAt: null },
    '/api/conversations/conv-2/skills': { harness: 'claude-code', running: true, effective: { skills: [], packs: [], count: 14 } },
    '/api/browser/tabs': { tabs: [{ tabId: 'a' }, { tabId: 'b' }], serverEpoch: 'e', revision: 1 },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input), window.location.origin).pathname;
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      posts.push(`${method} ${path} ${String(init?.body ?? '')}`.trim());
      return Response.json({});
    }
    return path in answers ? Response.json(answers[path]) : Response.json({ error: 'not found' }, { status: 404 });
  }));
});

afterEach(async () => {
  cleanup();
  await queries.cancelQueries();
  queries.clear();
  act(() => publishConnectionBreaks({ entries: [] }));
  useSkillsPanelStore.getState().close();
  delete native.__OVERDECK_NATIVE__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('the bar', () => {
  it('is the only header: Back, the title, the state and "⋯"', async () => {
    const onBack = vi.fn();
    const { container } = open({}, onBack);
    await more();
    expect(container.querySelectorAll('header')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Newest chat' })).toHaveClass('truncate');
    expect(screen.getAllByText('Newest chat')).toHaveLength(1);
    expect(container.querySelector('[class*="conversationHeaderShell"]')).toBeNull();
    // Above the part that scrolls, so that it stays while the keyboard is open.
    expect(container.querySelector('.phone-conversation-panel header')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['working', { currentTool: null }, 'live', /thinking|working/i, 'user'],
    ['waiting for you', { pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'] }, 'needs-you', /Needs your input/, 'assistant'],
    ['stopped', { sessionAlive: false, status: 'ended', endedAt: at }, 'ended', /Ended/, 'assistant'],
    ['error', { sessionAlive: false, spawnError: 'no quota' }, 'error', /Spawn failed/, 'assistant'],
  ] as const)('shows %s as a mark and says it to a screen reader', async (_name, extra, kind, words, last) => {
    if (last === 'user') stream.messages = [message('user')];
    const { container } = open(extra);
    await more();
    const header = container.querySelector('header')!;
    await waitFor(() => expect(header.querySelector('[data-status-kind]')).toHaveAttribute('data-status-kind', kind));
    expect(header.querySelector('[data-status-kind]')!.closest('[aria-hidden]')).not.toBeNull();
    expect(header.querySelector('.sr-only')).toHaveTextContent(words);
  });

  it('shows that the connection to Claude broke, also when a link opened the page', async () => {
    answers['/api/connection-breaks'] = { entries: [{ session: 'conv-2', id: 'conv-2', kind: 'conversation', label: 'One', issueId: null, role: null, since: at, tries: 0, state: 'operator', reason: null }] };
    const { container } = open();
    await more();
    await waitFor(() => expect(container.querySelector('header [data-status-kind]')).toHaveAttribute('data-status-kind', 'stuck'));
  });

  it('has a dot and says the number while answers are new', async () => {
    answers['/api/conversations/conv-2/questions'] = { complete: true, tracksSeen: true, rows: [question('q1', true), question('q2', true), question('q3', false)] };
    open();
    expect(await screen.findByRole('button', { name: 'More conversation actions, 2 new answers' })).toContainElement(screen.getByTestId('new-answer-dot'));
  });

  it('has no dot without a new answer', async () => {
    answers['/api/conversations/conv-2/questions'] = { complete: true, tracksSeen: true, rows: [question('q3', false)] };
    open();
    expect(await (await openSheet()).findByRole('button', { name: /^My questions/ })).toBeInTheDocument();
    expect(screen.queryByTestId('new-answer-dot')).toBeNull();
  });

  it.each([
    [[question('q1', false)], 'More conversation actions', false, false],
    [[question('q1', false), waits('q2')], 'More conversation actions, 1 question waits for you', false, true],
    [[question('q1', true), waits('q2'), waits('q3')], 'More conversation actions, 1 new answer, 2 questions wait for you', true, true],
  ])('says without a tap that a question waits, apart from a new answer: %#', async (rows, name, dot, sign) => {
    answers['/api/conversations/conv-2/questions'] = { complete: true, tracksSeen: true, rows };
    open();
    const button = await screen.findByRole('button', { name });
    expect(screen.queryByTestId('new-answer-dot') !== null).toBe(dot);
    expect(screen.queryByTestId('question-waits') !== null).toBe(sign);
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: /^My questions/ })).toBeInTheDocument();
  });

  it('stops the turn of a working Pi conversation', async () => {
    stream.messages = [message('user')];
    open({ harness: 'pi' });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop current turn' }));
    await waitFor(() => expect(posts).toContain('POST /api/conversations/conv-2/abort'));
  });

  it('offers no Stop for a turn that cannot be stopped; "Stop the agent" is in the sheet', async () => {
    stream.messages = [message('user')];
    open({ harness: 'claude-code' });
    const sheet = await openSheet();
    expect(screen.queryByRole('button', { name: 'Stop current turn' })).toBeNull();
    fireEvent.click(sheet.getByRole('menuitem', { name: 'Stop the agent' }));
    await waitFor(() => expect(posts.some((post) => post.includes('/conv-2/stop'))).toBe(true));
  });
});

describe('the sheet', () => {
  it('has the rows and the entries of the desktop header', async () => {
    answers['/api/conversations/conv-2/questions'] = { complete: true, tracksSeen: true, rows: [question('q1', true)] };
    open();
    await screen.findByRole('button', { name: /1 new answer$/ });
    const sheet = await openSheet();
    expect(sheet.getByRole('button', { name: /^My questions/ })).toHaveTextContent('1 new');
    expect(await sheet.findByText('14')).toBeInTheDocument();
    expect(sheet.getByRole('radio', { name: 'Conversation' })).toBeChecked();
    expect(sheet.getByRole('radio', { name: /^Terminal/ })).toBeDisabled();
    expect(sheet.getByText('Not on the phone yet. Use a computer.')).toBeInTheDocument();
    expect(sheet.getByRole('button', { name: 'Rename' })).toBeInTheDocument();
    await waitFor(() => expect(sheet.getByRole('button', { name: /^Browser/ })).toHaveTextContent('2'));
    const menu = within(sheet.getByRole('menu', { name: 'Conversation actions' }));
    for (const name of [/^Bookmarks/, /^Copy conversation id/, 'Copy link', 'Favorite', 'Regenerate title', 'Export transcript', 'Archive conversation', 'Stop the agent']) {
      expect(menu.getByRole(name instanceof RegExp && name.source.includes('Bookmarks') ? 'menuitemcheckbox' : 'menuitem', { name })).toBeInTheDocument();
    }
  });

  it('opens "My questions" and then the Skills panel, and closes itself', async () => {
    answers['/api/conversations/conv-2/questions'] = { complete: true, tracksSeen: true, rows: [question('q1', false)] };
    open();
    const first = await openSheet();
    fireEvent.click(await first.findByRole('button', { name: /^My questions/ }));
    expect(screen.queryByRole('dialog', { name: 'This conversation' })).toBeNull();
    expect(await screen.findByText('the questions are open')).toBeInTheDocument();
    fireEvent.click((await openSheet()).getByRole('button', { name: /^Skills/ }));
    expect(screen.queryByRole('dialog', { name: 'This conversation' })).toBeNull();
    expect(useSkillsPanelStore.getState().target).toMatchObject({ kind: 'conversation', name: 'conv-2' });
  });

  it.each([
    [/^Browser/, '/m/browser?conversation=conv-2'],
    [/^PAN-5/, '/m/pipeline?issue=PAN-5'],
    [/^Alpha/, '/m?tab=projects&project=alpha'],
    [/^Usage/, '/m?tab=usage'],
  ])('reaches %s in two taps', async (tool, path) => {
    open();
    fireEvent.click(await (await openSheet()).findByRole('button', { name: tool }));
    expect(address()).toBe(path);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the handoff target as a page of the phone', async () => {
    open({ handoffTargetConvId: 9 });
    fireEvent.click((await openSheet()).getByRole('menuitem', { name: 'Open handoff target' }));
    expect(address()).toBe('/m?conversation=9');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renames the conversation', async () => {
    open();
    const sheet = await openSheet();
    fireEvent.click(sheet.getByRole('button', { name: 'Rename' }));
    const field = sheet.getByRole('textbox', { name: 'Title of the conversation' });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: '  A better title ' } });
    answers['/api/conversations/2'] = chat({ title: 'A better title' });
    fireEvent.click(sheet.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'A better title' })).toBeInTheDocument();
    expect(posts).toEqual(['PATCH /api/conversations/conv-2 {"title":"A better title"}']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hides in the phone app what its token cannot do', async () => {
    native.__OVERDECK_NATIVE__ = true;
    open();
    const sheet = await openSheet();
    expect(sheet.queryByRole('button', { name: 'Rename' })).toBeNull();
    expect(sheet.queryByRole('menuitem', { name: 'Archive conversation' })).toBeNull();
    expect(sheet.getByRole('menuitem', { name: 'Stop the agent' })).toBeInTheDocument();
  });

  it('opens the model of a stopped chat in the same sheet, in the phone app only', async () => {
    const stopped = { sessionAlive: false, status: 'ended', endedAt: at, claudeSessionId: 's-1' };
    open(stopped);
    expect((await openSheet()).queryByRole('button', { name: /^Model/ })).toBeNull();
    cleanup();
    native.__OVERDECK_NATIVE__ = true;
    open(stopped);
    const row = (await openSheet()).getByRole('button', { name: /^Model/ });
    expect(row).toHaveTextContent('Opus 5.6 · Claude Code');
    fireEvent.click(row);
    const view = within(screen.getByRole('dialog', { name: 'Model' }));
    expect(view.getByText('Opus 5.6')).toHaveFocus();
    expect(view.getByText('The model is fixed once a conversation starts.')).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: 'Close' }));
    await openSheet();
  });

  it('has no terminal choice for a conversation that ended', async () => {
    open({ sessionAlive: false, status: 'ended', endedAt: at });
    expect((await openSheet()).queryByRole('radio')).toBeNull();
  });

  it('has the actions of a linked machine and none of the tools of this one', async () => {
    const remote = { id: -1, name: '@env-b/conv-9', title: 'Far away', origin: 'linked', environmentId: 'env-b', machineLabel: 'laptop', machineState: 'online' };
    answers['/api/conversations'] = [chat(remote)];
    open({}, () => {}, '@env-b/conv-9');
    const sheet = await openSheet();
    expect(sheet.getByRole('button', { name: 'Preview' })).toBeInTheDocument();
    for (const name of [/^Browser/, /^Usage/, /^Skills/]) expect(sheet.queryByRole('button', { name })).toBeNull();
  });

  it('never stays on screen for another chat', async () => {
    answers['/api/conversations/1'] = chat({ id: 1, name: 'conv-1', title: 'Older chat' });
    const { show } = open();
    await openSheet();
    show('1');
    expect(await screen.findByRole('heading', { level: 1, name: 'Older chat' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('About this conversation', () => {
  it('shows every fact in full, and the summary', async () => {
    open({ cwd: '/srv/elsewhere', transcriptMissing: true });
    await waitFor(() => expect(queries.getQueryData(['registered-projects'])).toBeDefined());
    const about = await openAbout();
    const facts = Object.fromEntries(about.getAllByRole('term').map((term) => [term.textContent, term.nextElementSibling?.textContent]));
    expect(facts).toMatchObject({ Title: 'Newest chat', Status: 'active', Project: 'Alpha', Branch: 'feature/longIn a worktree', Cost: '$12.40' });
    expect(facts.Folder).toContain('/srv/elsewhere');
    expect(facts['Folder outside project']).toContain('outside Alpha');
    expect(facts['Transcript missing']).toBeDefined();
    expect(await about.findByText('It adds a header.')).toBeInTheDocument();
    expect(about.getByText('Newest chat')).toHaveFocus();
    fireEvent.click(about.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('copies the whole path, which can be selected too', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({ writeText } as unknown as Clipboard);
    open();
    const about = await openAbout();
    expect(about.getByText(FOLDER)).toHaveClass('select-text');
    fireEvent.click(about.getByRole('button', { name: 'Copy folder' }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    expect(writeText).toHaveBeenCalledWith(FOLDER);
  });

  it('says so when the browser does not let the page copy', async () => {
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard);
    open();
    fireEvent.click((await openAbout()).getByRole('button', { name: 'Copy folder' }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringContaining("doesn't let this page copy")));
  });
});
