/** PAN-8211 WI-3: the delegation log on the Agents page, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationGroup, DelegationLogRecord, DelegationLogSummary, DelegationPairGroup } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { ViewLog } from '../log-view';

const record = (more: Partial<DelegationLogRecord> = {}): DelegationLogRecord => ({
  id: 'dlg_1', revision: 1, direction: 'sent', route: 'local', parentId: 'agent-pan-1', caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' }, callerModel: 'big-model',
  projectKey: 'overdeck', issueId: 'PAN-1', target: { kind: 'local', id: 'pi/small-model', label: 'small-model' }, targetModel: 'small-model', capabilities: ['gpu'],
  selection: { kind: 'policy', rule: 'worker-role', ruleVersion: 1, override: null, candidates: [], routeRef: null }, playbook: null, workerId: 'agent-pan-1-worker-1',
  summary: 'Fix the tests.', hasText: false, state: 'ended', queuePosition: null, outcome: 'completed', reason: null, decisions: [], attempts: 1,
  requestedAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 192_000,
  usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null }, ...more,
});
const QUEUED = record({ state: 'queued', queuePosition: 2, outcome: null, workerId: null, startedAt: null, endedAt: null, durationMs: null });

const group = (more: Partial<DelegationGroup> = {}): DelegationGroup => ({
  key: 'k', total: 1, outcomes: { completed: 1, refused: 0, failed: 0, canceled: 0, waiting: 0, open: 0 }, refusals: { count: 0, of: 0 }, failures: { count: 0, of: 0 },
  cost: { usd: null, known: 0, of: 0 }, estimate: null, ...more,
});
const pair = (caller: string, target: string, more: Partial<DelegationGroup> = {}): DelegationPairGroup =>
  ({ ...group({ key: caller + target, ...more }), caller: { kind: 'agent', label: caller }, target: { kind: 'local', label: target } });

let records: DelegationLogRecord[];
let summary: (url: URL) => DelegationLogSummary;
let refuse: number | 'offline' | null;
let onPost: (url: URL, body: unknown) => Response;
let asked: string[];

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=log');
  records = [record()];
  summary = () => ({ truncated: false, overall: group({ total: records.length }), pairs: [], capabilities: [], callers: [{ kind: 'agent', id: 'agent-pan-1', label: 'work' }], projects: ['overdeck'] });
  refuse = null;
  onPost = () => new Response('{}', { status: 500 });
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    asked.push(input);
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null) return Response.json({ error: 'A private task.' }, { status: refuse });
    const url = new URL(input, 'http://localhost');
    if (init?.method === 'POST') return onPost(url, JSON.parse(String(init.body)));
    if (url.pathname.endsWith('/summary')) return Response.json(summary(url));
    if (url.pathname.endsWith('/log')) return Response.json({ records, nextCursor: null });
    return Response.json({ record: records[0], text: 'The whole task.' });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = () => render(<QueryClientProvider client={new QueryClient()}><ViewLog /></QueryClientProvider>);
const pairs = async () => within(await screen.findByRole('table', { name: 'Common pairings' })).getAllByRole('row').slice(1);
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((cell) => cell.lastElementChild!.textContent);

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
    for (const text of ['2. Before: The desk was busy.', 'The configured default (rule worker-role, version 1)', 'Out of memory.', '3 min 12 s', '$0.50 reported', '$2.00 for the same tokens on big-model']) expect(details).toHaveTextContent(text);
    expect(within(details).getByRole('link', { name: 'PAN-1' })).toHaveAttribute('href', '/issues/PAN-1');
    expect(within(details).getByRole('link', { name: 'Open the worker' })).toHaveAttribute('href', '/agents?view=history&window=168&entry=agent-pan-1-worker-1');
    expect(await within(details).findByText('The whole task.')).toBeInTheDocument();
  });

  it('cancels a waiting one, and shows the confirmed end also after a reload', async () => {
    records = [QUEUED];
    const bodies: unknown[] = [];
    onPost = (url, body) => {
      bodies.push([url.pathname, body]);
      records = [{ ...QUEUED, revision: 2, state: 'ended', queuePosition: null, outcome: 'canceled' }];
      return Response.json({ code: 'canceled', record: records[0] });
    };
    const first = show();
    expect(await screen.findByText('Waiting, number 2 in line')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel: Fix the tests.' }));
    expect(await screen.findByText('Canceled')).toBeInTheDocument();
    expect(bodies).toEqual([['/api/agent-directory/log/dlg_1/cancel', { revision: 1 }]]);
    expect(screen.getByRole('status')).toHaveTextContent('Canceled. Nothing was started.');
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
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('It runs already.');
    fireEvent.click(screen.getByRole('button', { name: /Fix the tests\./ }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop the worker' }));
    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    expect(asked).toContain('/api/workers/agent-pan-1-worker-1/stop');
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
