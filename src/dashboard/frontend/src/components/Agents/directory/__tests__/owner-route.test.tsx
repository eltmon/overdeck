/** PAN-8213 WI-3: who alone writes at a vendor, and the changes that wait for them, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationLogRecord, VendorOwnership, VendorOwnersResponse, VendorWriteRequest } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { LogRow } from '../log-row';
import { RouteOwner } from '../owner-route';

const OPS = { id: 'desk/mb_ops', name: 'Ops' };
const DOCS = { id: 'desk/mb_docs', name: 'Docs' };
const soon = (hours: number): string => new Date(Date.now() + hours * 3_600_000 - 60_000).toISOString();
const acme = (more: Partial<VendorOwnership> = {}): VendorOwnership => ({ vendor: 'github', label: 'GitHub', account: 'acme', state: 'active', revision: 3, owner: OPS, next: null, writeKeys: 1, readKeys: 0, changedAt: soon(0), ...more });
const change = (more: Partial<VendorWriteRequest> = {}): VendorWriteRequest => ({
  id: 'w1', revision: 2, vendor: 'github', label: 'GitHub', account: 'acme', requester: 'agent-shop-1', issueId: 'SHOP-1', projectKey: 'shop', intent: 'Close issue 7.\nIt is done.',
  owner: OPS, ownerRevision: 3, blocked: 'paused', waiting: false, begun: false, requestedAt: soon(0), until: soon(24), ...more,
});

let view: VendorOwnersResponse;
let refuse: { status: number; error?: string; isChange?: true } | 'offline' | null;
let sent: Array<[string, Record<string, unknown>]>;
/** What a request becomes when the next owner cannot do it either. */
let stays: VendorWriteRequest | null;

beforeEach(() => {
  view = {
    ownerships: [acme()], bots: [OPS, DOCS], requests: [change()],
    connections: [
      { projectKey: 'shop', name: 'tickets', host: 'mcp.linear.app', vendors: ['linear'], account: null },
      { projectKey: 'site', name: 'tickets-read', host: 'mcp.linear.app', vendors: ['linear'], account: null },
      { projectKey: 'shop', name: 'github', host: 'mcp.github.example', vendors: ['github'], account: { vendor: 'github', account: 'acme', access: 'write' } },
    ],
  };
  refuse = null;
  sent = [];
  stays = null;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null && (!refuse.isChange || init?.method !== undefined)) return Response.json({ error: refuse.error ?? 'secret', code: 'x' }, { status: refuse.status });
    const path = input.replace('/api/agent-directory/vendors', '');
    if (init?.method === undefined) return Response.json(view);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push([path, body]);
    if (path.startsWith('/requests/')) view = { ...view, requests: body['choice'] === 'wait' ? [change({ waiting: true, revision: 3 })] : stays === null ? [] : [stays] };
    if (path === '/release') view = { ...view, ownerships: [] };
    if (path === '/transfer' || body['choice'] === 'reassign') view = { ...view, ownerships: [acme({ owner: DOCS, revision: 4 })] };
    return Response.json({});
  }));
});
afterEach(() => {
  cleanup();
  toast.success.mockReset();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const wrap = (children: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}><DialogProvider>{children}</DialogProvider></QueryClientProvider>);
const show = () => wrap(<RouteOwner />);
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const answerDialog = async (name: string) => fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));

describe('route.ac2: the operator decides about a change whose owner cannot work', () => {
  it('shows who asks, for what and until when, and waits when told', async () => {
    window.history.replaceState(null, '', '/agents?view=capabilities#vendor-owners');
    show();
    const list = await screen.findByRole('list', { name: 'Changes that wait' });
    expect(list).toHaveTextContent('agent-shop-1 asks for a change at GitHub, account acme, for SHOP-1. Ops is paused.');
    expect(list).toHaveTextContent('Close issue 7. It is done.');
    expect(list).toHaveTextContent('Nobody else gets it unless you say so. Without a decision it ends in 24 hours.');
    press('Wait for Ops');
    await waitFor(() => expect(list).toHaveTextContent('You said to wait. It goes on when Ops can do it'));
    expect(sent).toEqual([['/requests/w1/decide', { revision: 2, choice: 'wait' }]]);
    expect(screen.getByRole('status')).toHaveTextContent('The change waits for Ops.');
  });

  it('gives it to another owner only after that one is chosen, and names what was seen', async () => {
    show();
    await screen.findByRole('list', { name: 'Changes that wait' });
    press('Choose another owner');
    const form = screen.getByRole('form', { name: 'Another owner for the change of agent-shop-1' });
    expect(within(form).getByLabelText('New owner of the account')).toHaveFocus();
    expect(within(form).getAllByRole('option').map(({ textContent }) => textContent)).toEqual(['Docs']);
    expect(form).toHaveTextContent('What you allowed Ops is void.');
    expect(sent).toEqual([]);
    press('Give it the account');
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Changes that wait' })).toBeNull());
    expect(sent).toEqual([['/requests/w1/decide', { revision: 2, choice: 'reassign', owner: DOCS.id, ownerRevision: 3 }]]);
    expect(screen.getByRole('list', { name: 'Owners' })).toHaveTextContent('Docs writes there');
    expect(screen.getByRole('heading', { name: 'Who writes at a vendor' })).toHaveFocus();
  });

  it('closes the choice when the new owner cannot do the change either, and offers every decision again', async () => {
    stays = change({ owner: DOCS, ownerRevision: 4, revision: 3, blocked: 'other-project', requester: 'the command line', until: new Date(Date.now() + 24 * 3_600_000 + 20_000).toISOString() });
    show();
    await screen.findByRole('list', { name: 'Changes that wait' });
    press('Choose another owner');
    press('Give it the account');
    const list = screen.getByRole('list', { name: 'Changes that wait' });
    await waitFor(() => expect(list).toHaveTextContent('Docs does not work on this project.'));
    expect(list).toHaveTextContent('The command line asks for a change');
    expect(list).toHaveTextContent('ends in 24 hours');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose another owner' })).toHaveFocus());
    expect(screen.queryByRole('form', { name: /^Another owner/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel the change' })).toBeEnabled();
  });

  it('gives a change that was begun to nobody, and asks before it cancels', async () => {
    view = { ...view, requests: [change({ begun: true })] };
    show();
    expect(await screen.findByRole('list', { name: 'Changes that wait' })).toHaveTextContent('Ops had begun, so it cannot go to another bot.');
    expect(screen.queryByRole('button', { name: 'Choose another owner' })).toBeNull();
    press('Cancel the change');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('a part of it may be done already');
    await answerDialog('Cancel the change');
    await waitFor(() => expect(sent).toEqual([['/requests/w1/decide', { revision: 2, choice: 'cancel' }]]));
  });
});

describe('who owns an account', () => {
  it('assigns it with the keys as the operator described them, and counts an untouched key as one that writes', async () => {
    show();
    await screen.findByRole('list', { name: 'Owners' });
    press('Choose an owner');
    const form = screen.getByRole('form', { name: 'Choose an owner' });
    expect(within(form).getByLabelText('Vendor')).toHaveFocus();
    fireEvent.change(within(form).getByLabelText('Vendor'), { target: { value: 'github' } });
    expect(form).toHaveTextContent('github in shop belongs to acme already.');
    fireEvent.change(within(form).getByLabelText('Vendor'), { target: { value: 'linear' } });
    fireEvent.change(within(form).getByLabelText('Account or organization there'), { target: { value: ' acme ' } });
    fireEvent.change(within(form).getByLabelText(/^tickets-read in site/), { target: { value: 'read' } });
    expect(form).toHaveTextContent('Settings → Agent isolation');
    press('Make it the owner');
    await waitFor(() => expect(sent).toEqual([['/assign', {
      vendor: 'linear', account: 'acme', revision: 0, owner: OPS.id, connections: [{ projectKey: 'shop', name: 'tickets', access: 'write' }, { projectKey: 'site', name: 'tickets-read', access: 'read' }],
    }]]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose an owner' })).toHaveFocus());
  });

  it('changes the keys of an owned account after one was renewed, at the revision that was seen', async () => {
    view = { ...view, requests: [], connections: [
      { projectKey: 'shop', name: 'github', host: 'mcp.github.example', vendors: ['github'], account: null },
      { projectKey: 'shop', name: 'github-read', host: 'mcp.github.example', vendors: ['github'], account: { vendor: 'github', account: 'acme', access: 'read' } },
      { projectKey: 'site', name: 'github', host: 'mcp.github.example', vendors: ['github'], account: { vendor: 'github', account: 'other', access: 'write' } },
    ] };
    show();
    expect(await screen.findByRole('list', { name: 'Owners' })).toHaveTextContent('No account has the key of github in shop yet');
    press('Change the keys of GitHub, account acme');
    const form = screen.getByRole('form', { name: 'Change the keys of GitHub, account acme' });
    expect(within(form).getByLabelText(/^github in shop/)).toHaveFocus();
    expect(within(form).getByLabelText(/^github-read in shop/)).toHaveValue('read');
    expect(form).toHaveTextContent('github in site belongs to other already.');
    fireEvent.change(within(form).getByLabelText(/^github in shop/), { target: { value: 'other' } });
    expect(screen.getByRole('button', { name: 'Save the keys' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText(/^github in shop/), { target: { value: 'write' } });
    press('Save the keys');
    await waitFor(() => expect(sent).toEqual([['/assign', {
      vendor: 'github', account: 'acme', revision: 3, owner: OPS.id, connections: [{ projectKey: 'shop', name: 'github', access: 'write' }, { projectKey: 'shop', name: 'github-read', access: 'read' }],
    }]]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change the keys of GitHub, account acme' })).toHaveFocus());
  });

  it('transfers and ends the rule, each with the revision that was seen', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Transfer GitHub, account acme' }));
    press('Transfer');
    await waitFor(() => expect(screen.getByRole('list', { name: 'Owners' })).toHaveTextContent('Docs writes there'));
    press('End the rule for GitHub, account acme');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may write there without asking you');
    await answerDialog('End the rule');
    await screen.findByText(/No vendor has an owner/);
    expect(sent).toEqual([['/transfer', { vendor: 'github', account: 'acme', revision: 3, owner: DOCS.id }], ['/release', { vendor: 'github', account: 'acme', revision: 4 }]]);
  });

  it('keeps the form and says why when the server refuses', async () => {
    show();
    await screen.findByRole('list', { name: 'Owners' });
    press('Choose an owner');
    fireEvent.change(screen.getByLabelText('Account or organization there'), { target: { value: 'acme' } });
    refuse = { status: 409, error: 'This key belongs to other already.', isChange: true };
    press('Make it the owner');
    expect(await screen.findByRole('alert')).toHaveTextContent('This key belongs to other already.');
    expect(screen.getByLabelText('Account or organization there')).toHaveValue('acme');
  });

  it('is not there for others, says when it is offline, and says what is missing', async () => {
    refuse = { status: 403 };
    const { container } = show();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    cleanup();
    refuse = 'offline';
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The owners could not be loaded.');
    refuse = null;
    view = { ownerships: [], requests: [], bots: [], connections: [] };
    press('Try again');
    expect(await screen.findByText(/Only a managed bot of this computer/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose an owner' })).toBeNull();
  });
});

it('route.ac1: the log shows the owner, the requester and the decision on one chain', () => {
  const at = soon(0);
  const record = {
    id: 'dlg_1', revision: 5, direction: 'sent', route: 'owner', parentId: null, caller: { kind: 'agent', id: 'agent-shop-1', label: 'work' }, callerModel: null, projectKey: 'shop', issueId: 'SHOP-1',
    target: { kind: 'bot', id: OPS.id, label: 'Ops' }, targetModel: null, capabilities: ['write:github'],
    selection: { kind: 'matched', rule: 'required-capabilities', ruleVersion: 2, override: null, candidates: [], routeRef: null, write: { vendor: 'github', account: 'acme', owner: { id: OPS.id, label: 'Ops' }, revision: 3 } },
    playbook: null, workerId: 'agent-shop-1-worker-1', summary: 'Close issue 7.', hasText: false, state: 'ended', queuePosition: null, outcome: 'completed', reason: null,
    decisions: [
      { at, kind: 'admitted', code: null, reason: null }, { at, kind: 'decided', code: 'approve', reason: 'close_issue at GitHub for acme, owner revision 3', by: 'operator' },
      { at, kind: 'granted', code: null, reason: null }, { at, kind: 'wrote', code: 'done', reason: null },
    ],
    attempts: 1, requestedAt: at, startedAt: at, endedAt: at, durationMs: 1000, usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null },
  } as unknown as DelegationLogRecord;
  wrap(<ul><LogRow record={record} opened /></ul>);
  const row = document.querySelector('[data-component="delegation-row"]')!;
  for (const text of ['work → Ops', 'github, account acme, owner Ops, revision 3', 'vendor-owner, version 2', 'The operator allowed it: close_issue at GitHub for acme', 'The owner got the account', 'Done']) expect(row).toHaveTextContent(text);
  expect(within(row as HTMLElement).getAllByRole('list')[0]!.textContent).toMatch(/allowed it.*got the account.*Done/);
});
