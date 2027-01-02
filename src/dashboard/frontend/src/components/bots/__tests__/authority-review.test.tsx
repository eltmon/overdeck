/** PAN-8187 WI-3: the operator's view of requests and steps, against a small in-memory `/api/managed-bots/authority`. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotAuthorityOverview, ManagedBotGrant, ManagedBotReceipt, ManagedBotWaitingEffect } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { plain, ReviewManagedBotAuthority } from '../authority-review';
import { UNREACHABLE } from '../managedBotsApi';

const AT = '2026-12-31T12:00:00.000Z';
const ADA = { kind: 'member' as const, id: 'org/ada', label: 'Ada' };
const BO = { kind: 'chat' as const, id: 'slack/T1/U2', label: 'Bo' };
const GRANT: ManagedBotGrant = { id: 'mbg_1', botId: 'mb_ops', principal: ADA, rights: ['view', 'request', 'reply'], projects: ['site'], createdAt: AT, expiresAt: null, revokedAt: null };
const step = (overrides: Partial<ManagedBotWaitingEffect['effect']> = {}): ManagedBotWaitingEffect => ({
  effect: {
    id: 'mbe_1', jobId: 'mbj_2', botId: 'mb_docs', hostId: 'h', action: 'pull-request.merge', resource: 'example/site#7', args: JSON.stringify({ diff: '-old line\n+new line', method: 'squash' }),
    revision: '4f1c2ab', status: 'waiting', code: null, digest: 'digest-1', createdAt: AT, expiresAt: '2026-12-31T13:00:00.000Z', ...overrides,
  },
  hostLabel: 'Desk', projectKey: 'site', principal: ADA, source: 'team', grant: GRANT,
  chain: [{ jobId: 'mbj_1', botId: 'mb_ops', botName: 'Ops' }, { jobId: 'mbj_2', botId: 'mb_docs', botName: 'Docs' }], tool: null, chatId: null,
});
let seq = 0;
const receipt = (overrides: Partial<ManagedBotReceipt>): ManagedBotReceipt => ({ seq: ++seq, at: AT, botId: 'mb_ops', jobId: null, effectId: null, kind: 'request', outcome: 'filed', code: null, principal: ADA, action: null, ...overrides });

let state: ManagedBotAuthorityOverview;
let status: number;
let down: boolean;
let writes: Array<{ path: string; body: Record<string, unknown> }>;
let intercept: Response | null;
const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = String(input);
  if (down) throw new TypeError('Failed to fetch');
  if ((init?.method ?? 'GET') === 'GET') return path === '/api/managed-bots/authority' ? json(status === 200 ? state : { error: 'no', code: 'operator-in-person' }, status) : json({}, 404);
  const body = JSON.parse(String(init?.body)) as Record<string, any>;
  writes.push({ path, body });
  if (intercept) return intercept;
  if (path.endsWith('/decide')) {
    const denied = body['decision'] === 'deny';
    state = { ...state, waiting: [], receipts: [receipt({ kind: 'authorization', outcome: denied ? 'denied' : 'approved', botId: 'mb_docs', action: 'pull-request.merge', principal: { kind: 'operator', id: 'h', label: 'You' } }), ...state.receipts] };
    return json({ effect: { id: 'mbe_1', status: denied ? 'denied' : 'done', code: null } });
  }
  if (path.endsWith('/revoke')) {
    state = { ...state, waiting: [], grants: [], receipts: [receipt({ kind: 'grant', outcome: 'revoked' }), ...state.receipts] };
    return json({ grant: { ...GRANT, revokedAt: AT }, stoppedJobs: ['mbj_1'] });
  }
  const grant = { ...GRANT, id: 'mbg_2', botId: path.split('/')[3]!, principal: body['principal'], rights: body['rights'], projects: body['projects'] };
  state = { ...state, grants: [...state.grants, grant], receipts: [receipt({ kind: 'grant', outcome: 'granted', principal: body['principal'] }), ...state.receipts] };
  return json({ grant }, 201);
}

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider><ReviewManagedBotAuthority /></DialogProvider></QueryClientProvider>);
}
const heading = () => screen.getByRole('heading', { name: 'Requests and approvals' });

beforeEach(() => {
  seq = 0; status = 200; down = false; writes = []; intercept = null;
  state = {
    bots: [{ id: 'mb_ops', name: 'Ops', status: 'active', projects: ['site'] }, { id: 'mb_docs', name: 'Docs', status: 'active', projects: [] }],
    waiting: [step()], grants: [GRANT], receipts: [receipt({ outcome: 'refused', code: 'no-grant', principal: BO }), receipt({})], mayAdminister: true,
  };
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('review.ac1', () => {
  it('shows who asked, by which access and path, and the exact step', async () => {
    show();
    const card = await screen.findByTestId('managed-bot-step');
    for (const text of ['pull-request.merge', 'example/site#7', '4f1c2ab', 'Ada (org/ada), through team', 'Ada → Ops → Docs', 'Desk, project site']) expect(within(card).getByText(text)).toBeTruthy();
    expect(within(card).getByText(/^You let them ask on /)).toBeTruthy();
    expect(within(card).getByRole('region', { name: 'Details of pull-request.merge for Docs' }).textContent).toContain('-old line\n+new line');
  });

  it('denies the step that is on the screen, says what the requester sees, and adds one line to the record', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Deny pull-request.merge for Docs' }));
    expect(await screen.findByText('You denied pull-request.merge. Ada sees only that a step was not allowed.')).toBeTruthy();
    expect(writes).toEqual([{ path: '/api/managed-bots/effects/mbe_1/decide', body: { decision: 'deny', digest: 'digest-1' } }]);
    expect(screen.getByText('Nothing waits for you.')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Record', hidden: true })).getAllByText('You denied pull-request.merge for Docs.')).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it('writes out characters that hide or reorder a command, and never runs markup', async () => {
    state = { ...state, waiting: [step({ resource: 'safe\u202Egnp.exe', args: JSON.stringify({ text: '<img src=x onerror=alert(1)>\u200Bdone' }) })] };
    const { container } = show();
    expect(await screen.findByText('safe\\u{202e}gnp.exe')).toBeTruthy();
    expect(screen.getByText('<img src=x onerror=alert(1)>\\u{200b}done')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(plain('a\tb\nc')).toBe('a\tb\nc');
  });

  it('is not there for a viewer who may not see it', async () => {
    status = 403;
    show();
    await waitFor(() => expect(screen.queryByTestId('managed-bot-authority')).toBeNull());
  });
});

describe('review.ac2', () => {
  it('approves once, and says so when the access or the target changed in the meantime', async () => {
    intercept = json({ error: 'closed', code: 'closed', effect: { id: 'mbe_1', status: 'revoked', code: 'access-revoked' } }, 409);
    show();
    const approve = await screen.findByRole('button', { name: 'Approve once: pull-request.merge for Docs' });
    fireEvent.click(approve);
    expect((await screen.findByRole('alert')).textContent).toBe('pull-request.merge was not run. The access behind it was taken away. If it is still needed, the bot has to ask again.');
    intercept = null;
    fireEvent.click(screen.getByRole('button', { name: 'Approve once: pull-request.merge for Docs' }));
    expect(await screen.findByText('You approved pull-request.merge. It is done.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Approve once/ })).toBeNull();
  });

  it('says what became of a step that was decided on another device', async () => {
    show();
    const approve = await screen.findByRole('button', { name: 'Approve once: pull-request.merge for Docs' });
    state = { ...state, waiting: [], receipts: [receipt({ kind: 'effect', outcome: 'done', botId: 'mb_docs', effectId: 'mbe_1', action: 'pull-request.merge' })] };
    intercept = json({ error: 'closed', code: 'closed', effect: { id: 'mbe_1', status: 'done', code: null } }, 409);
    fireEvent.click(approve);
    expect((await screen.findByRole('alert')).textContent).toBe('pull-request.merge was decided before, here or on another device. Your decision changed nothing. It is done.');
    expect(screen.queryByTestId('managed-bot-step')).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it('sends no decision without a network, and none afterwards', async () => {
    show();
    const approve = await screen.findByRole('button', { name: 'Approve once: pull-request.merge for Docs' });
    vi.stubGlobal('navigator', { ...window.navigator, onLine: false });
    fireEvent.click(approve);
    expect((await screen.findByRole('alert')).textContent).toBe('Overdeck does not answer now, so nothing was decided. Nothing is sent later: decide again when it is back.');
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(server));
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(writes).toEqual([]);
  });

  it('says whether the step still waits when no answer came', async () => {
    show();
    const approve = await screen.findByRole('button', { name: 'Approve once: pull-request.merge for Docs' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'POST') throw new TypeError('Failed to fetch'); return server(input, init); }));
    fireEvent.click(approve);
    expect((await screen.findByRole('alert')).textContent).toBe('No answer came, and pull-request.merge still waits. Decide again.');
  });

  it('shows the record again after a restart, without a way to use it', async () => {
    state = { ...state, waiting: [], receipts: [receipt({ kind: 'effect', outcome: 'unknown', botId: 'mb_docs', action: 'pull-request.merge' }), receipt({ kind: 'authorization', outcome: 'approved', botId: 'mb_docs', action: 'pull-request.merge' })] };
    show();
    const record = await screen.findByRole('list', { name: 'Record', hidden: true });
    expect(within(record).getByText('You approved pull-request.merge for Docs.')).toBeTruthy();
    expect(within(record).getByText('Nobody knows whether pull-request.merge of Docs happened.')).toBeTruthy();
    expect(within(record).queryAllByRole('button', { hidden: true })).toEqual([]);
  });

  it('takes access away after a question, and drops what waited', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Take away the access of Ada to Ops' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Take away' }));
    expect(await screen.findByText('Ada cannot ask Ops any more.')).toBeTruthy();
    expect(writes.map(({ path }) => path)).toEqual(['/api/managed-bots/grants/mbg_1/revoke']);
    expect(screen.queryByTestId('managed-bot-step')).toBeNull();
  });
});

describe('letting somebody ask', () => {
  it('keeps the answers of the bot apart from the right to ask, and offers no approval', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Let them ask: Bo, Ops' }));
    const form = screen.getByRole('form', { name: 'Let Bo ask Ops' });
    expect(within(form).getByText('Who exactly: slack/T1/U2')).toBeTruthy();
    const answers = within(form).getByRole('checkbox', { name: 'Ops may answer Bo without asking you' });
    expect(document.activeElement).toBe(answers);
    fireEvent.click(answers);
    fireEvent.click(within(form).getByRole('checkbox', { name: 'site' }));
    fireEvent.change(within(form).getByRole('combobox', { name: 'For how long' }), { target: { value: '24' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Let them ask' }));
    expect(await screen.findByText(/^Bo can ask Ops now\./)).toBeTruthy();
    expect(writes).toEqual([{ path: '/api/managed-bots/mb_ops/grants', body: { principal: BO, rights: ['view', 'request', 'stop'], projects: ['site'], expiresInHours: 24 } }]);
    expect(screen.queryByRole('list', { name: 'Asked without access' })).toBeNull();
  });

  it('closes with Escape, keeps the error of the server, and is not offered without the right', async () => {
    const { unmount } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Let them ask: Bo, Ops' }));
    fireEvent.keyDown(screen.getByRole('form'), { key: 'Escape' });
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(heading());
    fireEvent.click(screen.getByRole('button', { name: 'Let them ask: Bo, Ops' }));
    intercept = json({ error: 'They have access already.', code: 'grant-exists' }, 409);
    fireEvent.click(screen.getByRole('button', { name: 'Let them ask' }));
    expect((await screen.findByRole('alert')).textContent).toBe('They have access already.');
    unmount();
    state = { ...state, mayAdminister: false };
    show();
    expect(within(await screen.findByRole('list', { name: 'Asked without access' })).getByText('Bo asked Ops and was refused.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Let them ask: Bo, Ops' })).toBeNull();
  });

  it('does not list a person whose access the operator has taken away since', async () => {
    state = { ...state, grants: [], receipts: [receipt({ kind: 'grant', outcome: 'revoked', principal: BO }), receipt({ outcome: 'refused', code: 'no-grant', principal: BO })] };
    show();
    await screen.findByRole('list', { name: 'Record', hidden: true });
    expect(screen.queryByRole('list', { name: 'Asked without access' })).toBeNull();
  });
});

describe('without an answer', () => {
  it('says that Overdeck does not answer, and that nothing waits when nothing does', async () => {
    down = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toContain(`Could not load the requests. ${UNREACHABLE}`);
    down = false;
    state = { ...state, waiting: [], grants: [], receipts: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Nothing waits for you.')).toBeTruthy();
  });
});

it('names a connected tool and its account, and not the id of what was allowed (PAN-8189)', async () => {
  state = { ...state, waiting: [{ ...step({ action: 'tool.call', resource: 'mbt_1' }), tool: { vendor: 'tracker', operation: 'close_issue', account: 'mba_0123456789abcdef' } }] };
  show();
  const card = await screen.findByTestId('managed-bot-step');
  expect(card).toHaveTextContent('close_issue of tracker');
  expect(card).toHaveTextContent('account mba_01234567');
  expect(card).not.toHaveTextContent('mbt_1');
  expect(within(card).getByRole('button', { name: 'Approve once: close_issue of tracker for Docs' })).toBeInTheDocument();
});
