/** PAN-8208 WI-3: why an agent got the work, in a conversation and in the log, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationExceptionView, DelegationLogRecord, DelegationMatch } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../../DialogProvider';
import { ViewLog } from '../log-view';
import { ExplainMatch } from '../match-explain';

const match = (more: Partial<DelegationMatch> = {}): DelegationMatch => ({
  rule: 'only-match', ruleVersion: 1, policyVersion: 4, tags: ['mobile-qa', 'screenshots'], taskType: null, target: { id: 'a2a/phone', label: 'phone' }, missing: [],
  reason: 'It has mobile-qa, screenshots, and no other agent that has this can take the work.', exception: null, candidatesLeftOut: 0, seenBy: null, ...more,
});
const record = (more: Partial<DelegationLogRecord> = {}, decided: DelegationMatch | undefined = match()): DelegationLogRecord => ({
  id: 'dlg_1', revision: 1, direction: 'sent', route: 'local', parentId: 'conv-1', caller: { kind: 'conversation', id: 'conv-1', label: 'conversation' }, callerModel: null,
  projectKey: 'overdeck', issueId: null, target: { kind: 'local', id: 'pi/small-model', label: 'small-model' }, targetModel: 'small-model', capabilities: decided ? [...decided.tags] : [],
  selection: {
    kind: 'matched', rule: 'required-capabilities', ruleVersion: 2, override: null, routeRef: null, match: decided,
    candidates: decided ? [{ id: 'a2a/phone', label: 'phone', reason: null }, { id: 'here/role:worker', label: 'worker', reason: 'It lacks mobile-qa.' }] : [],
  },
  playbook: null, workerId: 'agent-pan-1-worker-1', summary: 'Look at the app.', hasText: false, state: 'running', queue: null, outcome: null, reason: null, decisions: [], attempts: 1,
  requestedAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: null, durationMs: null,
  usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null }, ...more,
});
const REFUSED = record(
  { state: 'ended', outcome: 'refused', reason: 'worker lacks mobile-qa.', workerId: null, startedAt: null, endedAt: new Date().toISOString() },
  match({ rule: null, target: null, missing: ['mobile-qa'], tags: ['mobile-qa'], reason: 'worker lacks mobile-qa.' }),
);

let kept: DelegationLogRecord | null;
let exception: DelegationExceptionView | null;
let mayAllow: boolean;
let refuse: number | 'offline' | null;
let allowAnswer: () => Response;
let asked: Array<{ url: URL; body: unknown }>;

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=log&delegation=dlg_1');
  [kept, exception, mayAllow, refuse, asked] = [record(), null, false, null, []];
  allowAnswer = () => {
    exception = { ...exception!, state: 'allowed', by: 'Ed', reason: 'It can.', until: new Date(Date.now() + 3_600_000).toISOString() };
    return Response.json({ exception });
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    asked.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null) return Response.json({ error: 'phone and worker are private.' }, { status: refuse });
    if (url.pathname === '/api/playbooks/runs') return Response.json({ runs: [], mayDecide: false });
    if (url.pathname.endsWith('/allow')) return allowAnswer();
    if (url.pathname.endsWith('/summary')) return Response.json({ truncated: false, overall: { total: 0 }, pairs: [], capabilities: [], callers: [], projects: [] });
    // The list is empty, as it is when the delegation is older than the chosen time.
    if (url.pathname.endsWith('/log')) return Response.json({ records: kept && url.searchParams.has('limit') ? [kept] : [], nextCursor: null });
    return kept ? Response.json({ record: kept, text: null, exception, mayAllow, reviewRoute: null }) : Response.json({ code: 'unknown-delegation' }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (children: ReactNode) => render(<QueryClientProvider client={new QueryClient()}><DialogProvider>{children}</DialogProvider></QueryClientProvider>);
const line = () => document.querySelector('[data-component="explain-match"]');
const inConversation = () => show(<ExplainMatch callerId="conv-1" live />);
const fact = (name: string) => screen.getByText(name, { selector: 'dt' }).nextElementSibling!.textContent;

describe('explain.ac1: the target, the tags and the decision itself', () => {
  it('says in a conversation who got the work for which tags, and links to that delegation', async () => {
    inConversation();
    expect(await screen.findByText('Given to phone, matched on mobile-qa, screenshots.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Why: Look at the app.' })).toHaveAttribute('href', '/agents?view=log&delegation=dlg_1');
    expect(asked[0]!.url.searchParams.get('callerId')).toBe('conv-1');
  });

  it('finds it for a worker too', async () => {
    kept = record({ endedAt: '2026-01-01T00:00:00Z', state: 'ended', outcome: 'completed' });
    show(<ExplainMatch workerId="agent-pan-1-worker-1" />);
    expect(await screen.findByText(/^Given to phone/)).toBeInTheDocument();
    expect(asked[0]!.url.searchParams.get('workerId')).toBe('agent-pan-1-worker-1');
  });

  it('opens the decision of that time from the record, also when the list does not have it', async () => {
    show(<ViewLog />);
    expect(await screen.findByRole('heading', { name: 'The delegation you opened' })).toBeInTheDocument();
    expect(fact('Chosen by')).toBe('Matched on mobile-qa, screenshots');
    expect(fact('Why')).toBe('It has mobile-qa, screenshots, and no other agent that has this can take the work.');
    expect(fact('Rule')).toBe('only-match, version 1. Fleet policy version 4');
    expect(fact('Passed over')).toBe('worker: It lacks mobile-qa.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('The delegation you opened')).toBeNull();
    expect(window.location.search).toBe('?view=log');
  });

  it('says which version of the fleet policy and which house rules went along, and nothing when none did', async () => {
    const base = record();
    kept = { ...base, selection: { ...base.selection, policy: { revision: 4, route: 'phone-test', rules: ['read-only', 'billing'] } } };
    show(<ViewLog />);
    await screen.findByRole('heading', { name: 'The delegation you opened' });
    expect(fact('Fleet policy')).toBe('Version 4, the route phone-test. House rules: read-only, billing');
    cleanup();
    kept = base;
    show(<ViewLog />);
    await screen.findByRole('heading', { name: 'The delegation you opened' });
    expect(screen.queryByText('Fleet policy', { selector: 'dt' })).toBeNull();
  });

  it('is gone from a conversation an hour after the end, and was never there without a delegation', async () => {
    kept = record({ state: 'ended', outcome: 'completed', endedAt: new Date(Date.now() - 3_700_000).toISOString() });
    inConversation();
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(line()).toBeNull();
    cleanup();
    kept = null;
    inConversation();
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(line()).toBeNull();
  });
});

describe('explain.ac2: no false match, and nothing private', () => {
  it.each([
    ['by its description', match({ rule: 'by-description', tags: [] }), 'override', 'Given to phone, chosen by its description. No capability was required.'],
    ['by its name', match({ rule: 'named-target', tags: ['gpu'] }), 'override', 'Given to phone, named in the request. It has gpu.'],
    ['by the operator', match({ rule: 'operator-exception', missing: ['gpu'], exception: { by: 'Ed', at: '', reason: 'ok', missing: ['gpu'] } }), 'override', 'Given to phone without gpu. Ed allowed it for this job.'],
    ['by the default', undefined, 'policy', 'Given to small-model, the configured default.'],
  ] as const)('says when it was chosen %s', async (_how, decided, kind, text) => {
    const plain = record({}, decided);
    kept = { ...plain, selection: { ...plain.selection, kind, match: decided } };
    inConversation();
    expect(await screen.findByText(text)).toBeInTheDocument();
    if (decided?.tags.length === 0 || !decided) expect(line()).not.toHaveTextContent(/match/i);
  });

  it('shows nothing to a reader without access, in the conversation and in the log', async () => {
    refuse = 403;
    inConversation();
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(line()).toBeNull();
    cleanup();
    show(<ViewLog />);
    expect(await screen.findByText('The delegation log is private. Ask the person who runs this Overdeck.')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/phone|worker/);
  });

  it('says when a linked delegation is gone or could not be read', async () => {
    kept = null;
    show(<ViewLog />);
    expect(await screen.findByText('There is no such delegation, or it is older than the log keeps.')).toBeInTheDocument();
    cleanup();
    refuse = 'offline';
    show(<ViewLog />);
    expect(await screen.findByText(/The delegation could not be loaded\./)).toBeInTheDocument();
  });
});

describe('the exception for one refused job', () => {
  beforeEach(() => {
    kept = REFUSED;
    exception = { target: 'worker', missing: ['mobile-qa'], state: 'not-allowed', by: null, reason: null, until: null };
    mayAllow = true;
  });

  it('says in the conversation that nothing was started', async () => {
    inConversation();
    expect(await screen.findByText('Not started: worker lacks mobile-qa.')).toBeInTheDocument();
  });

  it('lets the operator allow it with a reason, and then waits for the same request', async () => {
    show(<ViewLog />);
    const group = within(await screen.findByRole('group', { name: 'Allow this one job' }));
    fireEvent.click(group.getByRole('button', { name: 'Allow this job' }));
    expect(asked.some(({ url }) => url.pathname.endsWith('/allow'))).toBe(false);
    fireEvent.change(group.getByLabelText('Reason'), { target: { value: 'It can.' } });
    fireEvent.click(group.getByRole('button', { name: 'Allow this job' }));
    expect(await group.findByRole('status')).toHaveTextContent(/^Ed allowed this job until .* It starts when exactly the same request comes again\. Reason: It can\.$/);
    expect(asked.find(({ url }) => url.pathname === '/api/agent-directory/log/dlg_1/allow')!.body).toEqual({ reason: 'It can.' });
    await waitFor(() => expect(screen.getByRole('group', { name: 'Allow this one job' })).toHaveFocus());
  });

  it('keeps the reason when the server says no', async () => {
    allowAnswer = () => Response.json({ code: 'not-allowed', error: 'x' }, { status: 403 });
    show(<ViewLog />);
    const field = await screen.findByLabelText('Reason');
    fireEvent.change(field, { target: { value: 'It can.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow this job' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only the person who runs this Overdeck can allow this, in their own sign-in.');
    expect(field).toHaveValue('It can.');
  });

  it('offers no form to a reader who cannot allow it', async () => {
    mayAllow = false;
    show(<ViewLog />);
    expect(await screen.findByText(/The person who runs this Overdeck can allow this one job\./)).toBeInTheDocument();
    expect(screen.queryByLabelText('Reason')).toBeNull();
  });
});
