/** PAN-8211 WI-3: the delegation log on the Agents page, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationGroup, DelegationLogRecord, DelegationLogSummary, DelegationPairGroup } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { SUMMARY_MS } from '../log-data';
import { ViewLog } from '../log-view';
import { stillRows } from '../useStillLog';

const record = (more: Partial<DelegationLogRecord> = {}): DelegationLogRecord => ({
  id: 'dlg_1', revision: 1, direction: 'sent', route: 'local', parentId: 'agent-pan-1', caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' }, callerModel: 'big-model',
  projectKey: 'overdeck', issueId: 'PAN-1', target: { kind: 'local', id: 'pi/small-model', label: 'small-model' }, targetModel: 'small-model', capabilities: ['gpu'],
  selection: { kind: 'policy', rule: 'worker-role', ruleVersion: 1, override: null, candidates: [], routeRef: null }, playbook: null, workerId: 'agent-pan-1-worker-1',
  summary: 'Fix the tests.', hasText: false, state: 'ended', queue: null, outcome: 'completed', reason: null, decisions: [], attempts: 1,
  requestedAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 192_000,
  usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null }, ...more,
});
const LINE = { target: 'desk', limit: 1, active: 1, position: 2, queuedAt: '2026-12-31T12:00:00.000Z', deadlineAt: '2026-12-31T12:15:00.000Z' };
const QUEUED = record({ state: 'queued', queue: LINE, outcome: null, workerId: null, startedAt: null, endedAt: null, durationMs: null });

const group = (more: Partial<DelegationGroup> = {}): DelegationGroup => ({
  key: 'k', total: 1, outcomes: { completed: 1, refused: 0, failed: 0, canceled: 0, waiting: 0, open: 0 }, refusals: { count: 0, of: 0 }, failures: { count: 0, of: 0 },
  cost: { usd: null, known: 0, of: 0 }, estimate: null, ...more,
});
const pair = (caller: string, target: string, more: Partial<DelegationGroup> = {}): DelegationPairGroup =>
  ({ ...group({ key: caller + target, ...more }), caller: { kind: 'agent', label: caller }, target: { kind: 'local', label: target } });

let records: DelegationLogRecord[];
let summary: (url: URL) => DelegationLogSummary;
let refuse: number | 'offline' | null;
let refuseNumbers: 'offline' | 'silent' | null;
let onPost: (url: URL, body: unknown) => Response;
let asked: string[];

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=log');
  records = [record()];
  summary = () => ({ truncated: false, overall: group({ total: records.length }), pairs: [], capabilities: [], callers: [{ kind: 'agent', id: 'agent-pan-1', label: 'work' }], projects: ['overdeck'] });
  refuse = null;
  refuseNumbers = null;
  onPost = () => new Response('{}', { status: 500 });
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    asked.push(input);
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null) return Response.json({ error: 'A private task.' }, { status: refuse });
    const url = new URL(input, 'http://localhost');
    if (init?.method === 'POST') return onPost(url, JSON.parse(String(init.body)));
    if (url.pathname === '/api/playbooks/runs') return Response.json({ runs: [], mayDecide: false });
    if (url.pathname.endsWith('/summary') && refuseNumbers === 'offline') throw new TypeError('Failed to fetch');
    if (url.pathname.endsWith('/summary') && refuseNumbers === 'silent') {
      return new Promise<Response>((_, reject) => { init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))); });
    }
    if (url.pathname.endsWith('/summary')) return Response.json(summary(url));
    if (url.pathname.endsWith('/log')) return Response.json({ records, nextCursor: null });
    return Response.json({ record: records[0], text: 'The whole task.' });
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  toast.success.mockReset();
  toast.error.mockReset();
  toast.info.mockReset();
  vi.unstubAllGlobals();
});

let client: QueryClient;
const show = () => {
  client = new QueryClient();
  return render(<QueryClientProvider client={client}><DialogProvider><ViewLog /></DialogProvider></QueryClientProvider>);
};
/** Every read again, as the next poll does it. */
const poll = () => act(async () => {
  await client.refetchQueries();
  // The client tells the page in the next task.
  await new Promise((resolve) => { setTimeout(resolve); });
});
const answer = (name: string) => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name }));
const tasks = () => screen.getAllByRole('listitem').map((row) => /Task \d/.exec(row.textContent!)?.[0]);
const pairs = async () => within(await screen.findByRole('table', { name: 'Common pairings' })).getAllByRole('row').slice(1);
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((cell) => cell.lastElementChild!.textContent);

it('names an outside caller of a published bot as one, and offers no worker to open or stop (PAN-8206)', async () => {
  records = [record({
    direction: 'received', route: 'a2a', caller: { kind: 'a2a', id: 'sc_1', label: 'Build server' }, target: { kind: 'bot', id: 'mb_1', label: 'Tester' },
    workerId: 'mbm_1', summary: null, state: 'running', outcome: null, endedAt: null, durationMs: null,
  })];
  show();
  const row = await screen.findByRole('listitem');
  if (row.querySelector('summary')) fireEvent.click(row.querySelector('summary')!);
  for (const button of within(row).queryAllByRole('button', { expanded: false })) fireEvent.click(button);
  expect(row).toHaveTextContent('an outside caller');
  expect(row).not.toHaveTextContent('from a linked machine');
  expect(await within(row).findByRole('link', { name: 'Who may ask this bot' })).toHaveAttribute('href', '/agents?view=capabilities#served-agents');
  expect(within(row).queryByRole('button', { name: /stop/i })).toBeNull();
  expect(within(row).queryByRole('link', { name: /worker/i })).toBeNull();
});

it('says that a request waits for the owner there, and not that no worker started (PAN-8542)', async () => {
  records = [record({ route: 'machine', target: { kind: 'machine', id: 'env-desk', label: 'desk' }, workerId: null, outcome: 'waits-for-owner', startedAt: null, endedAt: null, durationMs: null })];
  show();
  const row = await screen.findByRole('listitem');
  expect(row).toHaveTextContent('Waits for the owner there');
  fireEvent.click(within(row).getByRole('button', { expanded: false }));
  expect(row).toHaveTextContent('desk does not say what became of it');
  expect(row).not.toHaveTextContent('No worker started');
});

describe('the numbers', () => {
  it('shows another top pair for another time, and the same filter goes to the export', async () => {
    summary = (url) => ({
      truncated: false, overall: group({ total: 9 }), capabilities: [], callers: [], projects: ['overdeck'],
      pairs: url.searchParams.get('windowHours') === '168' ? [pair('work', 'small-model', { total: 5 }), pair('review', 'desk', { total: 1 })] : [pair('review', 'desk', { total: 9 }), pair('work', 'small-model', { total: 5 })],
    });
    show();
    expect((await pairs())[0]).toHaveTextContent('work → small-model');
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '30' } });
    await waitFor(async () => expect((await pairs())[0]).toHaveTextContent('review → desk'));
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'overdeck' } });
    expect(screen.getByRole('link', { name: 'Export as JSONL' })).toHaveAttribute('href', '/api/agent-directory/log/export.jsonl?windowHours=720&projectKey=overdeck');
    await waitFor(() => expect(asked).toContain('/api/agent-directory/log?windowHours=720&projectKey=overdeck'));
    expect(window.location.search).toBe('?view=log&days=30&logProject=overdeck');
  });

  it('says Unavailable for what nobody knows, and Estimate for what is one', async () => {
    summary = () => ({
      truncated: false, overall: group({ total: 9 }), capabilities: [{ ...group({ total: 2, failures: { count: 0, of: 2 } }), capability: 'gpu' }], callers: [], projects: [],
      pairs: [
        pair('work', 'small-model', { total: 8, refusals: { count: 1, of: 8 }, failures: { count: 2, of: 6 }, cost: { usd: 0.36, known: 2, of: 7 }, estimate: { actualUsd: 0.36, callerModelUsd: 2.08, known: 2 } }),
        pair('operator', 'elsewhere'),
      ],
    });
    show();
    const [known, unknown] = await pairs();
    expect(cells(known!)).toEqual(['8', '13%1 of 8', '33%2 of 6', '$0.36known for 2 of 7', '$2.08Estimate: about $1.72 saved, 2 compared']);
    expect(cells(unknown!)).toEqual(['1', 'Unavailable', 'Unavailable', 'Unavailable', 'Unavailable']);
    expect(cells(within(screen.getByRole('table', { name: 'Capabilities' })).getAllByRole('row')[1]!)).toEqual(['2', 'Unavailable', '0%0 of 2', 'Unavailable', 'Unavailable']);
  });

  it('shows five groups first, and all on request', async () => {
    summary = () => ({ truncated: false, overall: group({ total: 7 }), capabilities: [], callers: [], projects: [], pairs: Array.from({ length: 7 }, (_, n) => pair('work', `m${n}`)) });
    show();
    expect(await pairs()).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(await pairs()).toHaveLength(7);
  });
});

describe('one delegation', () => {
  it('opens to how it was chosen, its cost, its issue and its worker', async () => {
    records = [record({
      outcome: 'failed', attempts: 2, reason: 'Out of memory.', decisions: (['admitted', 'refused', 'admitted'] as const).map((kind) => ({ at: '', kind, code: kind, reason: kind === 'refused' ? 'The desk was busy.' : null })),
      hasText: true, usage: { tokens: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5, basis: 'reported', callerModelUsd: 2 },
    })];
    show();
    const row = await screen.findByRole('button', { name: /Fix the tests\./, expanded: false });
    expect(screen.getByText('Failed', { selector: '[data-component="delegation-state"]' })).toBeInTheDocument();
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    const details = document.getElementById(row.getAttribute('aria-controls')!)!;
    for (const text of ['2. Before: The desk was busy.', 'Chosen byThe configured default', 'Ruleworker-role, version 1', 'Out of memory.', '3 min 12 s', '$0.50 reported', '$2.00 for the same tokens on big-model']) expect(details).toHaveTextContent(text);
    expect(within(details).getByRole('link', { name: 'PAN-1' })).toHaveAttribute('href', '/issues/PAN-1');
    expect(within(details).getByRole('link', { name: 'Open the worker' })).toHaveAttribute('href', '/agents?view=history&window=168&entry=agent-pan-1-worker-1');
    expect(await within(details).findByText('The whole task.')).toBeInTheDocument();
  });

  it('cancels a waiting one, and shows the confirmed end also after a reload', async () => {
    records = [QUEUED];
    const bodies: unknown[] = [];
    onPost = (url, body) => {
      bodies.push([url.pathname, body]);
      records = [{ ...QUEUED, revision: 2, state: 'ended', queue: null, outcome: 'canceled' }];
      return Response.json({ code: 'canceled', record: records[0] });
    };
    const first = show();
    expect(await screen.findByText('Waiting, number 2 in line')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel: Fix the tests.' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Fix the tests.');
    await act(async () => answer('Keep it'));
    expect(bodies).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel: Fix the tests.' }));
    answer('Cancel the delegation');
    expect(await screen.findByText('Canceled')).toBeInTheDocument();
    expect(bodies).toEqual([['/api/agent-directory/log/dlg_1/cancel', { revision: 1 }]]);
    expect(toast.success).toHaveBeenCalledWith('Canceled. Nothing was started.');
    expect(screen.queryByRole('button', { name: /^Cancel/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Fix the tests\./ })).toHaveFocus();

    first.unmount();
    show();
    expect(await screen.findByText('Canceled')).toBeInTheDocument();
  });

  it('offers to stop a worker that waits for an answer, but not an external agent, whose run is over', async () => {
    const waits = { outcome: 'needs-input' } as const;
    records = [record(waits), record({ ...waits, id: 'dlg_2', route: 'a2a', summary: 'Look it up.' })];
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Look it up\./ }));
    expect(screen.queryByRole('button', { name: 'Stop the worker' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Fix the tests\./ }));
    expect(screen.getByRole('button', { name: 'Stop the worker' })).toBeInTheDocument();
  });

  it('claims no stop when the work had ended before', async () => {
    records = [record({ route: 'a2a', state: 'running', outcome: null, endedAt: null })];
    onPost = () => Response.json({ stopped: false });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Fix the tests\./ }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop the worker' }));
    answer('Stop the worker');
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('It had ended before.'));
    expect(toast.success).not.toHaveBeenCalled();

    // An external agent may not confirm that it canceled, so the page does not say that it did.
    onPost = () => Response.json({ stopped: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop the worker' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Stop the worker' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('The agent may still work on it.');
    answer('Stop the worker');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Overdeck stopped following the external agent.'));
  });

  it('says so when the start was faster, and then offers to stop the worker', async () => {
    records = [QUEUED];
    onPost = (url) => {
      if (url.pathname.endsWith('/stop')) {
        records = [record({ outcome: 'stopped' })];
        return Response.json({ stopped: true });
      }
      records = [record({ revision: 3, state: 'running', outcome: null, endedAt: null })];
      return Response.json({ code: 'already-running', record: records[0], error: 'It runs already.' }, { status: 409 });
    };
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel/ }));
    answer('Cancel the delegation');
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('It runs already.');
    fireEvent.click(screen.getByRole('button', { name: /Fix the tests\./ }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop the worker' }));
    answer('Stop the worker');
    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    expect(asked).toContain('/api/workers/agent-pan-1-worker-1/stop');
  });
});

describe('the rows stay where they are', () => {
  const task = (n: number, more: Partial<DelegationLogRecord> = {}) => record({ id: `dlg_${n}`, summary: `Task ${n}.`, ...more });

  it('waits with the rows until the numbers above them are read', async () => {
    let numbers = (_: Response) => {};
    const real = fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => (input.includes('/summary') ? new Promise<Response>((resolve) => { numbers = resolve; }) : real(input, init)));
    show();
    await waitFor(() => expect(client.getQueryCache().getAll().some(({ queryKey, state }) => queryKey[1] === 'rows' && state.data)).toBe(true));
    expect(screen.getByText('Loading the delegations…')).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).toBeNull();
    await act(async () => numbers(Response.json(summary(new URL('http://localhost')))));
    expect(await screen.findByText('Fix the tests.')).toBeInTheDocument();
  });

  it('waits for the numbers also when both are read again after a failure', async () => {
    refuse = 'offline';
    show();
    await screen.findByRole('alert');
    refuse = null;
    let numbers = (_: Response) => {};
    const real = fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => (input.includes('/summary') ? new Promise<Response>((resolve) => { numbers = resolve; }) : real(input, init)));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(client.getQueryCache().getAll().some(({ queryKey, state }) => queryKey[1] === 'rows' && state.data)).toBe(true));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
    expect(screen.queryByRole('listitem')).toBeNull();
    await act(async () => numbers(Response.json(summary(new URL('http://localhost')))));
    expect(await screen.findByText('Fix the tests.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not wait for numbers that never come', async () => {
    vi.useFakeTimers();
    refuseNumbers = 'silent';
    show();
    await act(() => vi.advanceTimersByTimeAsync(SUMMARY_MS - 100));
    expect(screen.queryByRole('listitem')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByRole('listitem')).toHaveTextContent('Fix the tests.');
  });

  it('says that only the numbers are missing, and shows them in one step on request', async () => {
    refuseNumbers = 'offline';
    summary = () => ({ truncated: false, overall: group({ total: 1 }), capabilities: [], callers: [], projects: [], pairs: [pair('work', 'small-model')] });
    show();
    expect(await screen.findByText('Fix the tests.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/^The numbers could not be loaded\. Try again$/);
    await poll();
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    refuseNumbers = null;
    await poll();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('The numbers are here now. Show');
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByRole('table', { name: 'Common pairings' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  /** Holds each answer with the numbers until the test gives it. */
  function holdNumbers(): (url?: string) => Promise<void> {
    const waiting: Array<() => void> = [];
    const real = fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input.includes('/summary')) await new Promise<void>((resolve) => { waiting.push(resolve); });
      return real(input, init);
    });
    return () => act(async () => {
      for (const give of waiting.splice(0)) give();
      await new Promise((resolve) => { setTimeout(resolve); });
    });
  }
  const top = (total: number) => ({ truncated: false, overall: group({ total }), capabilities: [], callers: [], projects: ['overdeck'], pairs: [pair('work', 'small-model', { total })] });

  for (const [way, enter] of [
    ['mouse', (log: Element) => fireEvent.pointerMove(log, { pointerType: 'mouse' })],
    ['keyboard', () => act(() => screen.getByLabelText('Time').focus())],
  ] as const) {
    it(`shows the numbers of another time also when they come last and the ${way} is in the log`, async () => {
      summary = (url) => top(url.searchParams.get('windowHours') === '720' ? 9 : 5);
      show();
      expect(cells((await pairs())[0]!)[0]).toBe('5');
      enter(document.querySelector('[data-component="delegation-log"]')!.firstElementChild!);
      const giveNumbers = holdNumbers();
      fireEvent.change(screen.getByLabelText('Time'), { target: { value: '30' } });
      await waitFor(() => expect(client.getQueryCache().getAll().some(({ queryKey, state }) => queryKey[1] === 'rows' && JSON.stringify(queryKey).includes('"30"') && state.data)).toBe(true));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
      expect(screen.queryByRole('listitem')).toBeNull();
      await giveNumbers();
      expect(cells((await pairs())[0]!)[0]).toBe('9');
      expect(screen.getByRole('listitem')).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'overdeck' })).toBeInTheDocument();
    });
  }

  it('shows what is true now when the first time is chosen again with the mouse in the log', async () => {
    summary = () => top(5);
    show();
    await pairs();
    fireEvent.pointerMove(document.querySelector('[data-component="delegation-log"]')!.firstElementChild!, { pointerType: 'mouse' });
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '30' } });
    await pairs();
    summary = () => top(6);
    records = [task(9), ...records];
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '7' } });
    expect(cells((await pairs())[0]!)[0]).toBe('6');
    expect(screen.getByText('Task 9.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show$/ })).toBeNull();
  });

  it('shows the numbers at once when the mouse presses Try again after they failed', async () => {
    refuseNumbers = 'offline';
    summary = () => top(5);
    show();
    const again = await screen.findByRole('button', { name: 'Try again' });
    fireEvent.pointerMove(again, { pointerType: 'mouse' });
    await poll();
    refuseNumbers = null;
    const giveNumbers = holdNumbers();
    fireEvent.click(again);
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
    // Nothing goes away before there is something to show.
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The numbers could not be loaded.');
    await giveNumbers();
    expect(cells((await pairs())[0]!)[0]).toBe('5');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });

  it('keeps new delegations out while the mouse is on the log, but changes the shown rows', async () => {
    records = [task(2, { state: 'running', outcome: null }), task(1)];
    show();
    const log = (await screen.findByText('Task 2.')).closest('[data-component="delegation-log"]')!.firstElementChild!;
    fireEvent.pointerMove(log, { pointerType: 'mouse' });
    records = [task(4), task(3), task(2, { outcome: 'failed' }), task(1)];
    await poll();
    expect(tasks()).toEqual(['Task 2', 'Task 1']);
    expect(screen.getByText('Failed', { selector: '[data-component="delegation-state"]' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 changes · Show' })).toBeInTheDocument();
    fireEvent.pointerLeave(log, { pointerType: 'mouse' });
    expect(tasks()).toEqual(['Task 4', 'Task 3', 'Task 2', 'Task 1']);

    fireEvent.pointerMove(log, { pointerType: 'mouse' });
    records = [task(5), ...records];
    await poll();
    fireEvent.click(screen.getByRole('button', { name: '1 change · Show' }));
    expect(tasks()[0]).toBe('Task 5');
  });

  it('lets a mouse that rests for a minute not hold the list', async () => {
    vi.useFakeTimers();
    records = [task(1)];
    show();
    await act(() => vi.advanceTimersByTimeAsync(100));
    fireEvent.pointerMove(screen.getByText('Task 1.'), { pointerType: 'mouse' });
    records = [task(2), task(1)];
    await act(() => vi.advanceTimersByTimeAsync(50_000));
    expect(tasks()).toEqual(['Task 1']);
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(tasks()).toEqual(['Task 2', 'Task 1']);
  });

  it('puts older rows below, and keeps a row that left the page of the server', () => {
    const now = [task(5), task(3, { outcome: 'failed' }), task(2), task(1)];
    const { records: shown, changes } = stillRows([task(4), task(3)], now);
    expect(shown.map(({ id, outcome }) => [id, outcome])).toEqual([['dlg_4', 'completed'], ['dlg_3', 'failed'], ['dlg_2', 'completed'], ['dlg_1', 'completed']]);
    expect(changes).toBe(1);
    expect(stillRows([task(1)], [task(3), task(2)])).toMatchObject({ records: [{ id: 'dlg_1' }], changes: 2 });
    expect(stillRows([], [task(1)])).toMatchObject({ records: [{ id: 'dlg_1' }], changes: 0 });
  });

  it('says over the page that a later read failed', async () => {
    show();
    expect(await screen.findByText('Fix the tests.')).toBeInTheDocument();
    refuseNumbers = 'offline';
    await poll();
    expect(screen.getByRole('alert')).toHaveTextContent('The numbers could not be loaded again. These are from before.');
    refuse = 'offline';
    await poll();
    expect(screen.getByRole('alert')).toHaveTextContent('The delegations could not be loaded again. This is how they were before.');
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });
});

describe('without data', () => {
  it('tells a person without access nothing about the content', async () => {
    refuse = 403;
    show();
    expect(await screen.findByText(/The delegation log is private/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Fix the tests|A private task|Asked by/);
  });

  it('says when it could not load, and loads on request', async () => {
    refuse = 'offline';
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The delegations could not be loaded.');
    refuse = null;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Fix the tests.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('explains an empty log', async () => {
    records = [];
    show();
    expect(await screen.findByText(/^No delegations here\./)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
