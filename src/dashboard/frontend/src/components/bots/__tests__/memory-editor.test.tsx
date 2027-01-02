/** PAN-8189 WI-3: the memory page of a bot, against a small in-memory server that keeps versions as the real one does. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotAbilities, ManagedBotNote, ManagedBotNoteRevision, ManagedBotOperationOffer, ManagedBotSuggestion, ManagedBotToolGrant } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { UNREACHABLE } from '../managedBotsApi';
import { EditorManagedBotMemory } from '../memory-editor';
import { setMemoryDraft } from '../memory-drafts';
import { lineDiff } from '../NoteDiff';

const BOT = 'mb_ops';
const AT = '2026-12-31T12:00:00.000Z';
interface Stored { id: string; kind: ManagedBotNote['kind']; projectKey: string | null; revisions: ManagedBotNoteRevision[] }
const version = (revision: number, text: string | null, more: Partial<ManagedBotNoteRevision> = {}): ManagedBotNoteRevision => ({ revision, action: revision === 1 ? 'create' : text === null ? 'delete' : 'edit', author: 'You', source: 'dashboard', fromRevision: null, at: AT, text, ...more });

let stored: Stored[];
let suggestions: ManagedBotSuggestion[];
let abilities: ManagedBotAbilities;
let offers: ManagedBotOperationOffer[] | null;
let isOwner: boolean;
let down: boolean;
let writes: Array<{ path: string; body: any }>;
const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

const latest = (note: Stored) => note.revisions.at(-1)!;
const mayEdit = (note: Stored) => isOwner || note.kind === 'private';
const viewOf = (note: Stored) => {
  const { revision, text, author, at } = latest(note);
  const { id, kind, projectKey } = note;
  return text === null ? { id, kind, projectKey, revision, deletedAt: at } : { id, botId: BOT, kind, projectKey, text, revision, author, updatedAt: at, mayEdit: mayEdit(note) };
};
const told = (audience: string | null) => ['You are Ops.', ...stored.filter((note) => latest(note).text !== null && (note.kind !== 'private' || audience === 'me')).map((note) => `> ${latest(note).text}`)].join('\n');

function write(path: string, body: any): Response {
  const change = /^\/api\/managed-bots\/memory\/([^/]+)\/change$/.exec(path);
  if (change) {
    const note = stored.find(({ id }) => id === change[1])!;
    if (body.revision !== latest(note).revision) return json({ code: 'stale-revision', error: 'This was changed since you loaded it. Load it again.', revision: latest(note).revision }, 409);
    const text = body.action === 'edit' ? body.text : body.action === 'delete' ? null : note.revisions.find(({ revision }) => revision === body.to)!.text;
    note.revisions.push(version(body.revision + 1, text, { action: body.action, fromRevision: body.to ?? null }));
    return json({ note: viewOf(note) });
  }
  if (path === `/api/managed-bots/${BOT}/memory`) {
    if (body.text.includes('password=')) return json({ code: 'looks-like-a-credential', error: 'This looks like it holds a password, a token or a key, so it was not saved.' }, 400);
    stored.push({ id: `n${stored.length + 1}`, kind: body.kind, projectKey: body.project, revisions: [version(1, body.text)] });
    return json({ note: viewOf(stored.at(-1)!) }, 201);
  }
  if (path.endsWith('/decide')) {
    const [entry] = suggestions.splice(suggestions.findIndex(({ id }) => path.includes(`/${id}/`)), 1);
    if (body.decision === 'reject') return json({ status: 'rejected' });
    stored.push({ id: `from-${entry!.id}`, kind: entry!.kind, projectKey: entry!.projectKey, revisions: [version(1, body.text ?? entry!.text, { source: 'suggestion' })] });
    return json({ note: viewOf(stored.at(-1)!) });
  }
  if (path.endsWith('/tools/offers')) return offers ? json({ operations: offers }) : json({ code: 'signed-out', error: 'tracker refused the sign-in of this account. Renew its key where you set it up, then load the list again.' }, 409);
  if (path.endsWith('/tools')) {
    const tool = grant({ id: 'mbt_new', account: body.account, operation: body.operation, asks: body.asks });
    abilities = { ...abilities, tools: [...abilities.tools, tool] };
    return json({ tool }, 201);
  }
  const revoked = /^\/api\/managed-bots\/tools\/([^/]+)\/revoke$/.exec(path)!;
  abilities = { ...abilities, tools: abilities.tools.filter(({ id }) => id !== revoked[1]) };
  return json({ status: 'revoked' });
}

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname;
  if (init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    writes.push({ path, body });
    return write(path, body);
  }
  if (path === '/api/managed-bots') return json({ bots: [{ kind: 'managed', id: BOT, name: 'Ops', status: 'active' }], mayManage: isOwner });
  if (path === `/api/managed-bots/${BOT}/abilities`) return json(abilities);
  if (path === `/api/managed-bots/${BOT}/context`) return json({ text: told(url.searchParams.get('audience')), leftOut: 0 });
  if (path === `/api/managed-bots/${BOT}/memory`) {
    const views = stored.map(viewOf);
    return json({ notes: views.filter((note) => 'text' in note), deleted: isOwner ? views.filter((note) => 'deletedAt' in note) : [], suggestions, projects: ['overdeck'], mayAdd: isOwner ? ['instructions', 'private', 'project'] : ['private'] });
  }
  const note = stored.find(({ id }) => path === `/api/managed-bots/memory/${id}`)!;
  return json({ note: viewOf(note), revisions: [...note.revisions].reverse() });
}

const grant = (more: Partial<ManagedBotToolGrant> = {}): ManagedBotToolGrant => ({
  id: 'mbt_1', botId: BOT, projectKey: 'overdeck', account: 'mba_old', vendor: 'tracker', operation: 'get_issue', description: 'Read an issue', asks: false, createdAt: AT, blocked: null, ...more,
});
const offer = (more: Partial<ManagedBotOperationOffer> = {}): ManagedBotOperationOffer => ({ name: 'get_issue', description: 'Read an issue', inputSchema: {}, readOnly: true, definition: 'def-1', ...more });

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider><EditorManagedBotMemory botId={BOT} /></DialogProvider></QueryClientProvider>);
}
const list = (name: string) => screen.findByRole('list', { name });
/** As in a browser: the button has the focus when it is pressed. */
const press = async (name: string | RegExp) => {
  const button = await screen.findByRole('button', { name });
  button.focus();
  fireEvent.click(button);
};
const confirmWith = async (name: string) => fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));
const search = (text: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: text } });

beforeEach(() => {
  down = false; isOwner = true; writes = []; suggestions = []; offers = [offer(), offer({ name: 'close_issue', description: 'Close an issue', readOnly: false, definition: 'def-2' })];
  stored = [
    { id: 'n1', kind: 'instructions', projectKey: null, revisions: [version(1, 'Be brief\nBe kind')] },
    { id: 'n2', kind: 'project', projectKey: 'overdeck', revisions: [version(1, 'Releases go out on Monday'), version(2, 'Releases go out on Friday', { author: 'Desk' })] },
    { id: 'n3', kind: 'private', projectKey: null, revisions: [version(1, 'The board meets in Lisbon')] },
  ];
  abilities = {
    skills: [{ name: 'triage', description: 'Sort new issues', blocked: null }, { name: 'gone', description: '', blocked: 'This computer has no skill with this name. Install it, or take the name out of the bot.' }],
    tools: [grant()], accounts: [{ id: 'mba_old', projectKey: 'overdeck', vendor: 'tracker', host: 'mcp.tracker.example' }], problems: ['overdeck: server local is a program on this computer.'], mayGrant: true,
  };
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  setMemoryDraft(BOT, null);
  vi.unstubAllGlobals();
});

describe('editor.ac1', () => {
  it('shows who changed what, and brings an old version back as a new one', async () => {
    show();
    await press('History of: Releases go out on Friday');
    const versions = await list('Versions');
    expect(within(versions).getByText(/^Version 2: changed by Desk/)).toBeInTheDocument();
    const diff = within(versions).getByRole('region', { name: 'Changes in version 2' });
    expect(diff.querySelector('del')).toHaveTextContent('Removed: − Releases go out on Monday');
    expect(diff.querySelector('ins')).toHaveTextContent('Added: + Releases go out on Friday');
    expect(within(versions).queryByRole('button', { name: 'Restore this version: 2' })).toBeNull();

    await press('Restore this version: 1');
    expect(await screen.findByRole('status')).toHaveTextContent('Version 1 is back, as a new version.');
    expect(writes).toMatchObject([{ path: '/api/managed-bots/memory/n2/change', body: { action: 'undo', to: 1, revision: 2 } }]);
    expect(await within(await list('Notes')).findByText('Releases go out on Monday')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit: Releases go out on Monday' })).toHaveFocus());
  });

  it('gives a member their own notes to change, and the rest to read', async () => {
    isOwner = false;
    stored[2]!.revisions = [version(1, 'I am on leave in March', { author: 'ada' })];
    abilities = { ...abilities, tools: [], accounts: [], problems: [], mayGrant: false };
    show();
    await screen.findByText('I am on leave in March');
    expect(screen.getByText('Releases go out on Friday')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^(Edit|History of|Delete): / }).map((button) => button.getAttribute('aria-label'))).toEqual([
      'Edit: I am on leave in March', 'History of: I am on leave in March', 'Delete: I am on leave in March',
    ]);
    for (const name of ['Write instructions', 'Allow a tool']) expect(screen.queryByRole('button', { name })).toBeNull();
    await press('Add a note');
    expect(screen.queryByRole('combobox', { name: 'For whom' })).toBeNull();
  });
});

describe('editor.ac2', () => {
  it('takes a deleted note out of the search and of what the bot is told, and can bring it back', async () => {
    show();
    const text = await screen.findByRole('region', { name: 'Text for the bot' });
    expect(text).toHaveTextContent('Lisbon');
    search('lisbon');
    expect(within(await list('Notes')).getAllByRole('listitem')).toHaveLength(1);
    await press('Delete: The board meets in Lisbon');
    await confirmWith('Delete');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Deleted. You can bring it back under Deleted.'));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Notes' })).toBeNull());
    await waitFor(() => expect(screen.getByRole('region', { name: 'Text for the bot' })).not.toHaveTextContent('Lisbon'));
    search('');
    expect(document.body).not.toHaveTextContent('Lisbon');

    await press(/^History of the deleted note: Private to you/);
    await press('Restore this version: 1');
    expect(await screen.findByRole('button', { name: 'Edit: The board meets in Lisbon' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('region', { name: 'Text for the bot' })).toHaveTextContent('Lisbon'));
  });

  it('opens the way back for an account that has another sign-in, and shows no credential', async () => {
    abilities = { ...abilities, tools: [grant({ blocked: 'The account was removed or has another sign-in now.' })], accounts: [{ id: 'mba_new', projectKey: 'overdeck', vendor: 'tracker', host: 'mcp.tracker.example' }] };
    offers = null;
    show();
    await press('Reconnect get_issue');
    const panel = screen.getByRole('group', { name: 'Reconnect get_issue of tracker' });
    expect(panel).toHaveTextContent('Renew it there. It is never shown here.');
    expect(await within(panel).findByRole('alert')).toHaveTextContent('tracker refused the sign-in of this account.');
    expect(panel.querySelector('input[type=password], input:not([type]), textarea')).toBeNull();

    offers = [offer()];
    await press(/^Load again: /);
    await press('Allow get_issue');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Ops may use get_issue now.'));
    // The one for the old account goes away with it.
    expect(writes.slice(-2)).toMatchObject([{ path: `/api/managed-bots/${BOT}/tools`, body: { account: 'mba_new', operation: 'get_issue', definition: 'def-1', asks: false } }, { path: '/api/managed-bots/tools/mbt_1/revoke' }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Reconnect/ })).toBeNull());
    expect(screen.getAllByTestId('managed-bot-tool')).toHaveLength(1);
  });

  it('says it when the server of the account is gone', async () => {
    abilities = { ...abilities, tools: [grant({ blocked: 'The account was removed.' })], accounts: [] };
    show();
    await press('Reconnect get_issue');
    expect(screen.getByRole('group', { name: /^Reconnect/ })).toHaveTextContent('overdeck has no server tracker the bot could use now.');
  });
});

describe('writing', () => {
  it('keeps the draft when somebody else was faster, and shows their text beside it', async () => {
    show();
    await press('Edit: Be brief');
    const form = screen.getByRole('form', { name: 'Edit: Instructions' });
    const field = within(form).getByRole('textbox', { name: 'Text' });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: 'Be brief\nBe exact' } });
    stored[0]!.revisions.push(version(2, 'Be long\nBe kind', { author: 'Laptop' }));
    fireEvent.submit(form);
    expect(await within(form).findByText(/^Laptop changed this meanwhile/)).toBeInTheDocument();
    expect(field).toHaveValue('Be brief\nBe exact');
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'));
    expect(latest(stored[0]!)).toMatchObject({ revision: 3, text: 'Be brief\nBe exact' });
  });

  it('keeps the draft when the note was deleted, or a search leaves it out', async () => {
    show();
    await press('Edit: The board meets in Lisbon');
    const form = screen.getByRole('form', { name: 'Edit: Private to you' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Text' }), { target: { value: 'The board meets in Porto' } });
    search('friday');
    stored[2]!.revisions.push(version(2, null));
    fireEvent.submit(form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('This was deleted meanwhile. Your text is still here');
    expect(within(form).getByRole('textbox', { name: 'Text' })).toHaveValue('The board meets in Porto');
  });

  it('adds a fact, refuses a credential beside the text, and gives the focus back on Escape', async () => {
    show();
    const add = await screen.findByRole('button', { name: 'Add a note' });
    add.focus();
    fireEvent.click(add);
    fireEvent.keyDown(screen.getByRole('form', { name: 'Add a note' }), { key: 'Escape' });
    expect(add).toHaveFocus();
    fireEvent.click(add);
    const form = screen.getByRole('form', { name: 'Add a note' });
    fireEvent.change(within(form).getByRole('combobox', { name: 'For whom' }), { target: { value: 'project' } });
    const field = within(form).getByRole('textbox', { name: 'Text' });
    fireEvent.change(field, { target: { value: 'password=hunter2' } });
    fireEvent.submit(form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('so it was not saved');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    fireEvent.change(field, { target: { value: 'CI runs on Linux' } });
    fireEvent.submit(form);
    expect(await screen.findByRole('button', { name: 'Edit: CI runs on Linux' })).toBeInTheDocument();
    expect(writes.at(-1)!.body).toMatchObject({ kind: 'project', project: 'overdeck', text: 'CI runs on Linux' });
  });

  it('shows a suggestion as text, and saves it only after a yes', async () => {
    suggestions = [{ id: 's1', botId: BOT, kind: 'project', projectKey: 'overdeck', text: '<b>Deploys</b> need\u202e a yes', createdAt: AT }];
    show();
    const card = await screen.findByTestId('managed-bot-suggestion');
    expect(card).toHaveTextContent('<b>Deploys</b> need\\u{202e} a yes');
    expect(writes).toEqual([]);
    await press(/^Edit first: /);
    const form = screen.getByRole('form', { name: 'Edit the suggestion' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Text' }), { target: { value: 'Deploys need a yes' } });
    fireEvent.submit(form);
    expect(await screen.findByRole('button', { name: 'Edit: Deploys need a yes' })).toBeInTheDocument();
    expect(writes).toEqual([{ path: '/api/managed-bots/suggestions/s1/decide', body: { decision: 'accept', text: 'Deploys need a yes' } }]);
    await waitFor(() => expect(screen.queryByTestId('managed-bot-suggestion')).toBeNull());
  });

  it('shows suggested instructions against yours, and names the version it was compared with', async () => {
    suggestions = [{ id: 's2', botId: BOT, kind: 'instructions', projectKey: null, text: 'Be brief\nBe exact', createdAt: AT }];
    show();
    const diff = await screen.findByRole('region', { name: 'Suggested instructions against yours' });
    expect(diff.querySelector('del')).toHaveTextContent('Be kind');
    await press(/^Accept: /);
    await waitFor(() => expect(writes[0]?.body).toEqual({ decision: 'accept', revision: 1 }));
  });
});

describe('a text that is not saved', () => {
  const field = () => screen.getByRole('textbox', { name: 'Text' });
  const draft = async (text = 'My draft') => {
    await press('Add a note');
    fireEvent.change(field(), { target: { value: text } });
  };
  const question = () => screen.findByRole('alertdialog', { name: 'Drop your text?' });

  it.each([
    ['Escape', () => fireEvent.keyDown(field(), { key: 'Escape' })],
    ['Cancel', () => press('Cancel')],
    ['Edit of another note', () => press('Edit: Be brief')],
    ['History of another note', () => press('History of: Be brief')],
    ['Allow a tool', () => press('Allow a tool')],
    ['Back to Bots', () => press('Back to Bots')],
  ])('is dropped by %s only after a yes', async (_name, leave) => {
    const pushed = vi.spyOn(window.history, 'pushState').mockImplementation(() => undefined);
    show();
    await list('Connected tools');
    await draft();
    await leave();
    await question();
    await confirmWith('Keep writing');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(field()).toHaveValue('My draft');
    expect(pushed).not.toHaveBeenCalled();
    await leave();
    await confirmWith('Drop it');
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a note' })).toBeNull());
    // Asking a server for its tools changes nothing.
    expect(writes.filter(({ path }) => !path.endsWith('/offers'))).toEqual([]);
    pushed.mockRestore();
  });

  it('is not asked about when nothing was changed', async () => {
    show();
    await draft('');
    fireEvent.change(field(), { target: { value: 'x' } });
    fireEvent.change(field(), { target: { value: '' } });
    await press('Edit: Be brief');
    expect(await screen.findByRole('form', { name: 'Edit: Instructions' })).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('stays when something else on the page is changed', async () => {
    suggestions = [{ id: 's1', botId: BOT, kind: 'project', projectKey: 'overdeck', text: 'Deploys need a yes', createdAt: AT }];
    show();
    await draft();
    await press(/^Reject: /);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Rejected.'));
    expect(field()).toHaveValue('My draft');
    await press('Delete: The board meets in Lisbon');
    await confirmWith('Delete');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Deleted.'));
    expect(field()).toHaveValue('My draft');
  });

  it('stays when its suggestion is decided in another window, or a search leaves it out', async () => {
    suggestions = [{ id: 's1', botId: BOT, kind: 'project', projectKey: 'overdeck', text: 'Deploys need a yes', createdAt: AT }];
    show();
    await press(/^Edit first: /);
    fireEvent.change(field(), { target: { value: 'My draft' } });
    search('lisbon');
    suggestions = [];
    await press('Delete: The board meets in Lisbon');
    await confirmWith('Delete');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Deleted.'));
    expect(field()).toHaveValue('My draft');
  });

  it('is there again after a look at another page, and the browser asks before the window closes', async () => {
    const closing = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    show();
    await draft();
    expect(closing()).toBe(true);
    cleanup();
    show();
    await screen.findByRole('form', { name: 'Add a note' });
    expect(field()).toHaveValue('My draft');
    fireEvent.submit(screen.getByRole('form', { name: 'Add a note' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'));
    expect(closing()).toBe(false);
  });
});

describe('the place on the page', () => {
  it('keeps the order of the notes, and goes on at the one that was changed', async () => {
    show();
    const texts = () => screen.getAllByRole('button', { name: /^Edit: / }).map((button) => button.getAttribute('aria-label'));
    await press('Edit: The board meets in Lisbon');
    // The server lists the newest first.
    stored.reverse();
    fireEvent.change(screen.getByRole('textbox', { name: 'Text' }), { target: { value: 'The board meets in Porto' } });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit: The board meets in Porto' })).toHaveFocus());
    expect(texts()).toEqual(['Edit: Be brief', 'Edit: Releases go out on Friday', 'Edit: The board meets in Porto']);
  });

  it('goes on at the next row after a delete, and at the heading of the section after the last one', async () => {
    show();
    for (const [name, next] of [['Delete: Releases go out on Friday', () => screen.getByText('The board meets in Lisbon').closest('li')], ['Delete: The board meets in Lisbon', () => screen.getByRole('heading', { name: 'Notes' })]] as const) {
      await press(name);
      await confirmWith('Delete');
      await waitFor(() => expect(next()).toHaveFocus());
    }
    await press('Take away get_issue');
    await confirmWith('Take away');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Connected tools' })).toHaveFocus());
  });
});

it('says that a text is missing or too long in characters, and sends neither', async () => {
  show();
  await press('Add a note');
  const form = screen.getByRole('form', { name: 'Add a note' });
  const field = within(form).getByRole('textbox', { name: 'Text' });
  fireEvent.submit(form);
  expect(await within(form).findByRole('alert')).toHaveTextContent('Write a text first.');
  expect(form).not.toHaveTextContent(/byte|\d/);
  // 2,040 letters of two bytes each: 1,040 too many.
  fireEvent.change(field, { target: { value: 'é'.repeat(2_040) } });
  expect(form).toHaveTextContent(`Too long: shorten it by about ${(1_040).toLocaleString()} characters.`);
  fireEvent.submit(form);
  expect(field).toHaveFocus();
  expect(writes).toEqual([]);
});

it('searches instructions, notes, projects, skills and tools', async () => {
  show();
  await list('Connected tools');
  await list('Notes');
  const shown = () => screen.queryAllByRole('list').map((element) => element.getAttribute('aria-label')).filter((name) => name !== null && name !== 'Servers a bot cannot use');
  for (const [text, expected] of [['sort new', ['Skills']], ['KIND', ['Instructions']], ['get_issue', ['Connected tools']], ['overdeck', ['Notes', 'Projects', 'Connected tools']], ['nowhere', []]] as const) {
    search(text);
    expect(shown(), text).toEqual(expected);
  }
  expect(screen.getAllByText('Nothing here matches your search.')).toHaveLength(5);
});

it('lets a tool that can change something only be allowed with a question each time, and takes one away after a yes', async () => {
  show();
  await press('Allow a tool');
  expect(await screen.findByRole('button', { name: 'Allow, ask me each time: close_issue' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Allow close_issue' })).toBeNull();
  await press('Allow, ask me each time: close_issue');
  await waitFor(() => expect(screen.getAllByTestId('managed-bot-tool')).toHaveLength(2));
  await press('Take away get_issue');
  await confirmWith('Take away');
  await waitFor(() => expect(screen.getAllByTestId('managed-bot-tool')).toHaveLength(1));
  expect(screen.getByTestId('managed-bot-tool')).toHaveTextContent('close_issue');
});

it('shows what the bot is told in a chat with others', async () => {
  show();
  expect(await screen.findByRole('region', { name: 'Text for the bot' })).toHaveTextContent('Lisbon');
  fireEvent.change(screen.getByRole('combobox', { name: 'In a chat with' }), { target: { value: 'others' } });
  await waitFor(() => expect(screen.getByRole('region', { name: 'Text for the bot' })).not.toHaveTextContent('Lisbon'));
});

it('says when it is empty, and when Overdeck does not answer', async () => {
  stored = [];
  abilities = { skills: [], tools: [], accounts: [], problems: [], mayGrant: true };
  show();
  expect(await screen.findByText('This bot has no instructions.')).toBeInTheDocument();
  expect(screen.getByText('No notes yet.')).toBeInTheDocument();
  expect(await screen.findByText('This bot has no connected tools.')).toBeInTheDocument();
  await press('Allow a tool');
  expect(screen.getByRole('group', { name: 'Allow a tool' })).toHaveTextContent('No project of this bot has a server with a web address.');
  cleanup();
  down = true;
  show();
  expect(await screen.findByRole('alert')).toHaveTextContent(`Could not load all of this page. ${UNREACHABLE}`);
});

it('finds the lines that changed', () => {
  expect(lineDiff('a\nb\nc\nd', 'a\nc\nx\nd')).toEqual([
    { kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'same', text: 'c' }, { kind: 'added', text: 'x' }, { kind: 'same', text: 'd' },
  ]);
  expect(lineDiff('a\na', 'a')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'a' }]);
  expect(lineDiff('', 'new')).toEqual([{ kind: 'added', text: 'new' }]);
});
