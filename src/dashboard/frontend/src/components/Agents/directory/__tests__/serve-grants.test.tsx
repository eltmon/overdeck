/** PAN-8206 WI-3: who may ask a published bot from outside, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ServedAgent, ServingView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { GrantsServe, ServedNote } from '../serve-grants';

/** Built at run time: a literal would look like a leaked key to a push scan. */
const TOKEN = ['oda', '7'.repeat(64)].join('_');
const AT = '2026-12-31T12:00:00.000Z';
const agent = (more: Partial<ServedAgent> = {}): ServedAgent => ({
  id: 'aa11', botId: 'mb_qa', botName: 'Tester', name: 'Phone QA', description: 'Tests phone apps.', skills: ['mobile-qa'], reach: 'loopback',
  endpoint: 'http://127.0.0.1:3011/a2a/aa11', cardUrl: 'http://127.0.0.1:3011/a2a/aa11/.well-known/agent-card.json', createdAt: AT, unavailable: null,
  callers: [
    { id: 'sc_build', label: 'Build server', project: 'overdeck', createdAt: AT, lastUsedAt: AT, conversation: 'mbot-one' },
    { id: 'sc_ada', label: 'Ada', project: null, createdAt: AT, lastUsedAt: null, conversation: null },
  ],
  ...more,
});

let view: ServingView;
let refuse: { status: number; error?: string; isChange?: true } | 'offline' | null;
let sent: Array<[string, Record<string, unknown>]>;
let client: QueryClient;

beforeEach(() => {
  view = { served: [agent()], candidates: [{ botId: 'mb_ops', name: 'Ops', tags: ['releases'] }], projects: { mb_qa: ['overdeck', 'payroll'], mb_ops: [] }, publicOrigins: [] };
  refuse = null;
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null && (!refuse.isChange || init?.method !== undefined)) return Response.json({ error: refuse.error ?? 'secret', code: 'x' }, { status: refuse.status });
    const path = input.replace('/api/agent-directory/serving', '');
    if (init?.method === undefined) return Response.json(view);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push([`${init.method} ${path}`, body]);
    let extra = {};
    if (path.startsWith('/callers/')) view = { ...view, served: view.served.map((served) => ({ ...served, callers: served.callers.filter(({ id }) => id !== path.slice('/callers/'.length)) })) };
    else if (path.endsWith('/callers')) {
      const caller = { id: 'sc_new', label: String(body['label']), project: body['project'] as string | null, createdAt: AT, lastUsedAt: null, conversation: null };
      view = { ...view, served: view.served.map((served) => ({ ...served, callers: [...served.callers, caller] })) };
      extra = { callerId: 'sc_new', token: TOKEN };
    } else if (init.method === 'DELETE') view = { ...view, served: [], candidates: [...view.candidates, { botId: 'mb_qa', name: 'Tester', tags: [] }] };
    else {
      view = { ...view, candidates: [], served: [...view.served, agent({ id: 'bb22', botId: 'mb_ops', botName: 'Ops', name: 'Ops', description: String(body['description']), callers: [] })] };
      extra = { servedId: 'bb22' };
    }
    return Response.json({ ...view, ...extra });
  }));
});
afterEach(() => {
  cleanup();
  toast.success.mockReset();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const show = () => {
  client = new QueryClient();
  return render(<QueryClientProvider client={client}><DialogProvider><GrantsServe /></DialogProvider></QueryClientProvider>);
};
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const answerDialog = async (name: string) => fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));

describe('grants.ac1: each caller has its own access', () => {
  it('shows who may ask, for which project and since when, and revokes one without the other', async () => {
    show();
    const callers = await screen.findByRole('list', { name: 'Callers of Phone QA' });
    expect(callers).toHaveTextContent('The bot may read overdeck for it · last access');
    expect(callers).toHaveTextContent('AdaNo project · never used');
    expect(within(callers).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/conv/mbot-one']);
    press('Revoke Build server');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('it cannot read earlier answers any more. The other callers of Phone QA keep their access.');
    await answerDialog('Revoke');
    await waitFor(() => expect(callers).not.toHaveTextContent('Build server'));
    expect(callers).toHaveTextContent('Ada');
    expect(sent).toEqual([['DELETE /callers/sc_build', {}]]);
    expect(screen.getByRole('status')).toHaveTextContent('Build server has no access to Phone QA any more.');
  });

  it('keeps the access when the question is answered with no', async () => {
    show();
    await screen.findByText('Build server');
    press('Revoke Build server');
    await answerDialog('Keep it');
    expect(sent).toEqual([]);
  });

  it('shows a new credential once, and keeps it out of the address, the stored view and the messages', async () => {
    show();
    await screen.findByText('Build server');
    press('Add a caller');
    expect(screen.getByLabelText('Who is it')).toHaveFocus();
    type('Who is it', ' CI ');
    const form = screen.getByRole('form', { name: 'Add a caller of Phone QA' });
    expect(form).toHaveTextContent('repeat its instructions and its skills. The bot uses none of its connected tools for it');
    fireEvent.change(screen.getByLabelText('Project the bot may read for it'), { target: { value: 'payroll' } });
    expect(form).toHaveTextContent('read out every file of payroll, the facts you saved about it, and the instructions and skills of the bot. The bot uses none of its connected tools');
    press('Create credential');
    const field = await screen.findByLabelText('Credential');
    expect(field).toHaveValue(TOKEN);
    expect(field).toHaveFocus();
    expect(sent).toEqual([['POST /aa11/callers', { label: 'CI', project: 'payroll' }]]);
    expect(window.location.href).not.toContain(TOKEN);
    expect(JSON.stringify(client.getQueryCache().getAll().map(({ state }) => state.data))).not.toContain(TOKEN);
    expect(JSON.stringify([toast.success.mock.calls, toast.error.mock.calls])).not.toContain(TOKEN);

    press('Done');
    expect(screen.queryByLabelText('Credential')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a caller' })).toHaveFocus();
    await waitFor(() => expect(JSON.stringify(client.getMutationCache().getAll())).not.toContain(TOKEN));
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(screen.getByRole('list', { name: 'Callers of Phone QA' })).toHaveTextContent('CI');
  });

  it('unpublishes with all callers, and says that the address will not come back', async () => {
    show();
    await screen.findByText('Build server');
    press('Unpublish');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('it gets a new address and needs new credentials');
    await answerDialog('Unpublish');
    await screen.findByText('Nothing is published.');
    expect(sent).toEqual([['DELETE /aa11', {}]]);
  });
});

describe('grants.ac2: what is available, and who decides', () => {
  it('a paused bot shows unavailable, with its reason', async () => {
    view = { ...view, served: [agent({ unavailable: 'The bot is paused. Callers get no answer until you resume it.' })] };
    show();
    expect(await screen.findByText(/^Unavailable\./)).toHaveTextContent('Unavailable. The bot is paused. Callers get no answer until you resume it.');
  });

  it('somebody who is not the operator gets nothing of it', async () => {
    refuse = { status: 403, error: 'secret bot' };
    const { container } = show();
    await waitFor(() => expect(container.querySelector('section')).toBeNull());
    expect(container).not.toHaveTextContent('secret bot');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a change that the server refuses changes nothing here and says why', async () => {
    show();
    await screen.findByText('Build server');
    press('Publish a bot');
    type('Description on its card', 'Watches releases.');
    refuse = { status: 403, error: 'Only the operator can do this, from their own sign-in.', isChange: true };
    press('Publish');
    expect(await screen.findByText('Only the operator can do this, from their own sign-in.')).toBeInTheDocument();
    expect(screen.getByLabelText('Description on its card')).toHaveValue('Watches releases.');
    expect(screen.queryByRole('heading', { name: /^Ops/ })).toBeNull();
  });

  it('publishes for this computer unless the operator chooses more, with only the tags they tick', async () => {
    show();
    await screen.findByText('Build server');
    press('Publish a bot');
    expect(screen.getByLabelText('Programs on this computer')).toBeChecked();
    expect(screen.getByLabelText('releases')).not.toBeChecked();
    type('Description on its card', 'Watches releases.');
    press('Publish');
    await screen.findByRole('heading', { name: /^Ops/ });
    expect(sent).toEqual([['POST ', { target: 'mb_ops', description: 'Watches releases.', skills: [], reach: 'loopback' }]]);
    expect(screen.getByRole('status')).toHaveTextContent('Nobody may ask it before you add a caller.');
  });

  it('the local network needs an address, and the internet a public address and a second yes', async () => {
    const first = show();
    await screen.findByText('Build server');
    press('Publish a bot');
    type('Description on its card', 'Watches releases.');
    fireEvent.click(screen.getByLabelText('Also the local network'));
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Also the internet'));
    expect(screen.getByRole('form', { name: 'Publish a bot' })).toHaveTextContent('This computer has no public address that is switched on. Turn on Public MCP in Settings → Anywhere first.');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    first.unmount();

    view = { ...view, publicOrigins: ['https://desk.example.com'] };
    show();
    await screen.findByText('Build server');
    press('Publish a bot');
    type('Description on its card', 'Watches releases.');
    fireEvent.click(screen.getByLabelText('Also the internet'));
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Everybody on the internet may find this bot and read its card'));
    press('Publish');
    await waitFor(() => expect(sent[0]?.[1]).toMatchObject({ reach: 'public', origin: 'https://desk.example.com', confirmPublic: true }));
  });

  it('says what is missing: nothing published, no bot, no connection', async () => {
    view = { served: [], candidates: [], projects: {}, publicOrigins: [] };
    const first = show();
    expect(await screen.findByText('Nothing is published.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Bots page' })).toHaveAttribute('href', '/bots');
    first.unmount();
    refuse = 'offline';
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The published bots could not be loaded.');
    refuse = null;
    press('Try again');
    expect(await screen.findByText('Nothing is published.')).toBeInTheDocument();
  });

  it('explains that this links no computer, and a published conversation points here', async () => {
    window.history.replaceState(null, '', '/agents?view=capabilities#served-agents');
    show();
    expect(await screen.findByText(/This links no computer/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Served to outside callers' })).toHaveFocus();
    render(<ServedNote />);
    expect(screen.getByRole('link', { name: 'Who may ask it' })).toHaveAttribute('href', '/agents?view=capabilities#served-agents');
  });
});
