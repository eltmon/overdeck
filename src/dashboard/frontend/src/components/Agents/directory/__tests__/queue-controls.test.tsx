/** PAN-8212 WI-3: what waits, how to cancel it, and the limit of a target, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationLimitChange, DelegationLogRecord, DelegationTarget, TargetLoad } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { ViewLog } from '../log-view';
import { ControlsQueue } from '../queue-controls';
import { DiscoverTags } from '../tags-discover';

interface Job { id: string; caller: string; state: DelegationLogRecord['state']; outcome: DelegationLogRecord['outcome']; revision: number }
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let jobs: Job[];
let load: TargetLoad;
let changes: DelegationLimitChange[];
let refuse: number | 'offline' | null;
let posts: Array<[string, Record<string, unknown>]>;
/** Whoever reads. The operator sees everything. */
let reader: string;

const line = () => jobs.filter(({ state }) => state === 'queued');
const atWork = () => jobs.filter(({ state }) => state === 'running').length;
function recordOf({ id, caller, state, outcome, revision }: Job): DelegationLogRecord {
  const place = line().findIndex((job) => job.id === id) + 1;
  return {
    id, revision, direction: 'sent', route: 'a2a', parentId: caller, caller: { kind: 'conversation', id: caller, label: 'conversation' }, callerModel: null, projectKey: 'overdeck', issueId: null,
    target: { kind: 'a2a', id: 'phone', label: 'phone' }, targetModel: null, capabilities: [], selection: { kind: 'override', rule: 'named', ruleVersion: 1, override: null, routeRef: null, candidates: [] },
    playbook: null, workerId: state === 'queued' ? null : `worker-${id}`, summary: `Brief of ${id}.`, hasText: false, state, outcome, reason: null,
    queue: place === 0 ? null : { target: 'phone', limit: load.limit, active: atWork(), position: place, queuedAt: ago(MINUTE), deadlineAt: new Date(Date.now() + 14 * MINUTE).toISOString() },
    decisions: [{ at: ago(5 * MINUTE), kind: 'waiting', code: 'target-busy', reason: '1 of 1 at work at phone, position 1' }], attempts: 1,
    requestedAt: ago(5 * MINUTE), startedAt: state === 'queued' || outcome === 'canceled' ? null : ago(2 * MINUTE), endedAt: state === 'ended' ? ago(MINUTE) : null, durationMs: null,
    usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null },
  };
}
/** As on the server: the first in the line gets the place that became free. */
function complete(id: string): void {
  Object.assign(jobs.find((job) => job.id === id)!, { state: 'ended', outcome: 'completed', revision: 9 });
  const next = line()[0];
  if (next && (load.limit === null || atWork() < load.limit)) Object.assign(next, { state: 'running', revision: next.revision + 1 });
}
const job = (id: string, caller: string, state: Job['state']): Job => ({ id, caller, state, outcome: null, revision: 1 });

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=log');
  [refuse, posts, changes, reader] = [null, [], [], 'operator'];
  load = { limit: 1, standard: 1, isSet: false, waitMinutes: 15, revision: 0, active: 1, waiting: 2, waitingSince: ago(MINUTE) };
  jobs = [job('theirs', 'conv-other', 'running'), job('first', 'conv-1', 'queued'), job('second', 'conv-1', 'queued')];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null) return Response.json({ error: 'Brief of theirs.' }, { status: refuse });
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.replace('/api/agent-directory', '');
    const mine = jobs.filter(({ caller }) => reader === 'operator' || caller === reader);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push([path, body]);
      if (path === '/targets/limit') {
        if (body.revision !== load.revision) return Response.json({ code: 'stale-revision', error: 'Somebody changed this limit.' }, { status: 409 });
        load = { ...load, limit: (body.limit as number | null) ?? load.standard, isSet: body.limit !== null, waitMinutes: body.waitMinutes as number, revision: load.revision + 1 };
        changes.unshift({ at: new Date().toISOString(), revision: load.revision, author: 'You', limit: body.limit as number | null, waitMinutes: load.waitMinutes });
        return Response.json(load);
      }
      const found = mine.find(({ id }) => path === `/log/${id}/cancel`);
      if (!found) return Response.json({ code: 'unknown-delegation' }, { status: 404 });
      if (found.state !== 'queued' || found.revision !== body.revision) return Response.json({ code: 'already-running', record: recordOf(found), error: 'The delegation runs already.' }, { status: 409 });
      Object.assign(found, { state: 'ended', outcome: 'canceled', revision: found.revision + 1 });
      return Response.json({ code: 'canceled', record: recordOf(found) });
    }
    if (path === '/api/playbooks/runs') return Response.json({ runs: [], mayDecide: false });
    if (path === '/log/summary') return Response.json({ truncated: false, overall: { total: 0 }, pairs: [], capabilities: [], callers: [], projects: [] });
    if (path === '/log') {
      const caller = url.searchParams.get('callerId');
      const records = mine.filter((one) => (caller === null || one.caller === caller) && (!url.searchParams.has('state') || one.state === 'queued')).map(recordOf).reverse();
      return Response.json({ records: records.slice(0, Number(url.searchParams.get('limit') ?? 50)), nextCursor: null });
    }
    if (path.startsWith('/log/')) return Response.json({ record: recordOf(jobs.find(({ id }) => path === `/log/${id}`)!), text: null, exception: null, mayAllow: false, reviewRoute: null });
    if (path === '/targets/limit/history') return Response.json({ changes });
    if (path === '/targets/history') return Response.json({ changes: [] });
    if (path === '/targets') return Response.json({ targets: targets(), mayEdit: true });
    return Response.json({ error: 'not here' }, { status: 403 });
  }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const target = (more: Partial<DelegationTarget>): DelegationTarget => ({
  id: 'a2a/phone', kind: 'a2a', hostId: 'phone.example', hostLabel: 'phone.example', name: 'phone', description: null, descriptionOrigin: null, tags: [], revision: 0,
  reachability: 'reachable', grant: 'granted', selectable: true, unavailable: null, ...more,
});
const targets = () => [target({ load }), target({ id: 'desk/mb_1', kind: 'bot', hostId: 'desk', hostLabel: 'desk', name: 'Ops' })];

let client: QueryClient;
function show(children: ReactNode) {
  client = new QueryClient();
  return render(<QueryClientProvider client={client}><DialogProvider>{children}</DialogProvider></QueryClientProvider>);
}
const poll = () => act(async () => {
  await client.refetchQueries();
  await new Promise((resolve) => { setTimeout(resolve); });
});
const conversation = (callerId = 'conv-1') => show(<ControlsQueue callerId={callerId} live />);
const places = () => [...document.querySelectorAll('[data-component="waiting-job"]')].map((row) => row.textContent);
const confirmCancel = async () => fireEvent.click(await screen.findByRole('button', { name: 'Cancel the delegation' }));

describe('controls.ac1: the place in the line, and who can cancel', () => {
  it('shows each waiting job with its place and its end, and follows the line', async () => {
    conversation();
    // A job that ends after midnight has its weekday before the time.
    expect(await screen.findByText(/^Next in line for phone, 1 of 1 at work\. It waits until (\w+,? )?\d/)).toBeInTheDocument();
    expect(places()).toEqual([expect.stringContaining('Brief of first.Next in line'), expect.stringContaining('Brief of second.Number 2 in line')]);
    complete('theirs');
    await poll();
    await waitFor(() => expect(places()).toEqual([expect.stringContaining('Brief of second.Next in line')]));
  });

  it('cancels one job once, after a question, and keeps the focus there', async () => {
    conversation();
    const button = await screen.findByRole('button', { name: 'Cancel: Brief of first.' });
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep it' }));
    expect(posts).toEqual([]);
    fireEvent.click(button);
    await confirmCancel();
    await waitFor(() => expect(places()).toEqual([expect.stringContaining('Brief of second.Next in line')]));
    expect(posts).toEqual([['/log/first/cancel', { revision: 1 }]]);
    expect(toast.success).toHaveBeenCalledWith('Canceled. Nothing was started.');
    expect(screen.getByRole('group', { name: 'Waiting work' })).toHaveFocus();
  });

  it('says so when the job has started in the meantime', async () => {
    conversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel: Brief of first.' }));
    complete('theirs');
    await confirmCancel();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The delegation runs already.'));
    expect(jobs.find(({ id }) => id === 'first')!.state).toBe('running');
  });

  it.each<[string, () => void]>([
    ['somebody else asked for it', () => { reader = 'conv-other'; }],
    ['the log is private', () => { refuse = 403; }],
    ['nothing was read yet', () => { refuse = 'offline'; }],
  ])('shows no brief and no button when %s', async (_why, arrange) => {
    arrange();
    const { container } = conversation();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await poll();
    expect(container).not.toHaveTextContent('Brief');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('never shows the jobs of the conversation that was open before', async () => {
    const { rerender } = conversation();
    await screen.findByText('Brief of first.');
    rerender(<QueryClientProvider client={client}><DialogProvider><ControlsQueue callerId="conv-other" live /></DialogProvider></QueryClientProvider>);
    expect(places()).toEqual([]);
    await poll();
    expect(places()).toEqual([]);
  });

  it('says that the places can be old while Overdeck cannot be reached', async () => {
    conversation();
    await screen.findByText('Brief of first.');
    refuse = 'offline';
    await poll();
    expect(await screen.findByRole('status')).toHaveTextContent('This may have changed. Overdeck cannot be reached.');
    expect(places()).toHaveLength(2);
  });
});

describe('controls.ac2: what an end changes, and work without a limit', () => {
  const row = (id: string) => screen.getByText(`Brief of ${id}.`).closest('li')!;

  it('moves the next job up in the log and says how long it waited', async () => {
    show(<ViewLog />);
    await screen.findByText('Brief of second.');
    expect(row('first')).toHaveTextContent('Waiting, number 1 in line');
    complete('theirs');
    await poll();
    await waitFor(() => expect(row('first')).toHaveTextContent('Running'));
    expect(row('theirs')).toHaveTextContent('Done');
    expect(row('second')).toHaveTextContent('Waiting, number 1 in line');
    fireEvent.click(within(row('first')).getByRole('button', { expanded: false }));
    expect(await within(row('first')).findByText('3 min in line, then it started')).toBeInTheDocument();
    fireEvent.click(within(row('second')).getByRole('button', { expanded: false }));
    expect(await within(row('second')).findByText(/^Next in line for phone, 1 of 1 at work/)).toBeInTheDocument();
  });

  it('shows nothing in a conversation whose work all runs', async () => {
    load = { ...load, limit: null };
    jobs = ['a', 'b', 'c'].map((id) => job(id, 'conv-1', 'running'));
    conversation();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await poll();
    expect(places()).toEqual([]);
  });
});

describe('the limit of a target', () => {
  const open = async (name = 'phone') => {
    show(<DiscoverTags />);
    const row = (await screen.findByRole('button', { name: new RegExp(`^${name}`) })).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: new RegExp(`^${name}`) }));
    return within(row);
  };

  it('says how busy it is and where the limit is kept', async () => {
    const row = await open();
    expect(row.getByText(/^1 at most\. 1 at work, 2 waiting/)).toHaveTextContent('Other computers that use this agent are not counted.');
    expect(row.getByText('Can take work, 2 waiting')).toBeInTheDocument();
    cleanup();
    const bot = await open('Ops');
    expect(bot.getByText('desk keeps the limit of this bot. It is in the settings of the bot there.')).toBeInTheDocument();
    expect(bot.queryByRole('button', { name: 'Change the limit' })).toBeNull();
  });

  it('is changed by the operator, and the history says who did', async () => {
    const row = await open();
    fireEvent.click(row.getByRole('button', { name: 'Change the limit' }));
    const field = row.getByLabelText('Jobs at once');
    expect(field).toHaveFocus();
    expect(field).toHaveValue(null);
    fireEvent.change(field, { target: { value: '3' } });
    fireEvent.change(row.getByLabelText('Longest wait, in minutes'), { target: { value: '30' } });
    fireEvent.submit(row.getByRole('form', { name: 'Limit of phone' }));
    await waitFor(() => expect(row.getByText(/^3 at most/)).toBeInTheDocument());
    expect(posts).toEqual([['/targets/limit', { id: 'a2a/phone', revision: 0, limit: 3, waitMinutes: 30 }]]);
    expect(row.getByRole('button', { name: 'Change the limit' })).toHaveFocus();
    fireEvent.click(row.getByRole('button', { name: 'History' }));
    expect(await row.findByRole('list', { name: 'Limits of phone' })).toHaveTextContent('3 at once, 30 minutes at most You');
  });

  it('keeps what was typed when somebody else was faster', async () => {
    const row = await open();
    fireEvent.click(row.getByRole('button', { name: 'Change the limit' }));
    fireEvent.change(row.getByLabelText('Jobs at once'), { target: { value: '5' } });
    load = { ...load, limit: 2, isSet: true, revision: 4 };
    fireEvent.submit(row.getByRole('form'));
    expect(await row.findByRole('alert')).toHaveTextContent('It is now 2, and 15 minutes at most. What you typed is still here.');
    expect(row.getByLabelText('Jobs at once')).toHaveValue(5);
    fireEvent.click(row.getByRole('button', { name: 'Save mine over it' }));
    fireEvent.submit(row.getByRole('form'));
    await waitFor(() => expect(load.limit).toBe(5));
  });
});
