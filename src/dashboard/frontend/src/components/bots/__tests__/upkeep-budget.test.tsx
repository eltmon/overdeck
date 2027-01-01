/** PAN-8193 WI-1: the budget of a managed bot on its page, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotLimits, ManagedBotSpend, ManagedBotSpendPeriod } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { UNREACHABLE } from '../managedBotsApi';
import { ManagedBotUpkeepPage } from '../upkeep-page';

const AT = '2026-12-31T12:00:00.000Z';
const period = (over: Partial<ManagedBotSpendPeriod> = {}): ManagedBotSpendPeriod => ({ from: AT, resetsAt: '2027-01-01T00:00:00.000Z', limitUsd: null, settledUsd: 0, heldUsd: 0, unknownUsd: 0, unknownTurns: 0, leftUsd: null, ...over });
const spend = (id: string, over: Partial<ManagedBotSpend> = {}): ManagedBotSpend => ({
  id, kind: 'chat', requester: { kind: 'member', id: 'org/ada', label: 'ada' }, source: 'dashboard', hostId: 'env', jobId: 'mbj_1', model: 'claude-sonnet-5-6', startedAt: AT, endedAt: AT, estimateUsd: 1, actualUsd: 0.25, code: null, ...over,
});
const LIMITS: ManagedBotLimits = { budget: null, revision: 0, day: period(), month: period(), running: 0, pause: null, usualUsd: null, recent: [], mayChange: true };

let limits: ManagedBotLimits;
let posts: any[];
let refusal: { status: number; body: object } | null;
let down: boolean;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const { pathname } = new URL(String(input), 'http://localhost');
  if (pathname === '/api/managed-bots') return json({ bots: [{ kind: 'managed', id: 'mb_ops', name: 'Ops' }], mayManage: true });
  if (pathname === '/api/managed-bots/mb_ops/tidy') return json({ settings: null, revision: 0, next: null, blocked: null, maxUsd: 0.5, runs: [], proposals: [], done: [] });
  if (pathname === '/api/managed-bots/mb_ops/look') return json({ settings: null, revision: 0, next: [], blocked: null, maxUsd: 0.5, runs: [], steps: [], mayChange: true });
  if (pathname !== '/api/managed-bots/mb_ops/limits') return json({ error: 'There is nothing here.' }, 404);
  if (init?.method !== 'POST') return json(limits);
  const body = JSON.parse(String(init.body));
  posts.push(body);
  if (refusal) return json(refusal.body, refusal.status);
  limits = { ...limits, budget: body.budget, revision: limits.revision + 1, day: { ...limits.day, limitUsd: body.budget.dailyUsd, leftUsd: body.budget.dailyUsd } };
  return json({ ...limits, replayed: false });
}

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider><ManagedBotUpkeepPage botId="mb_ops" /></DialogProvider></QueryClientProvider>,
);
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  [limits, posts, refusal, down] = [LIMITS, [], null, false];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the budget of a bot', () => {
  it('says why new work waits, and keeps what was spent, set aside and unknown apart', async () => {
    limits = {
      ...LIMITS, budget: { dailyUsd: 5, monthlyUsd: null, turnUsd: 1, maxRunning: 3, timeZone: 'Europe/Berlin' }, revision: 2, running: 1,
      day: period({ limitUsd: 5, settledUsd: 2.5, heldUsd: 1, unknownUsd: 1, unknownTurns: 1, leftUsd: 0.5 }), month: period({ settledUsd: 12, unknownUsd: 1, unknownTurns: 1 }),
      pause: { code: 'budget-reached', until: '2027-01-01T00:00:00.000Z', reason: 'The budget of this day is $5.00: $2.50 spent.' },
      recent: [spend('1'), spend('2', { kind: 'worker', actualUsd: null }), spend('3', { endedAt: null, actualUsd: null }), spend('4', { code: 'budget-stopped', actualUsd: 2, requester: { kind: 'operator', id: 'env', label: 'You' } })],
    };
    show();
    expect((await screen.findByTestId('bot-budget-pause')).textContent).toMatch(/^New work waits until Jan 1, 2027, 1:00\sAM \(Europe\/Berlin\)\. The budget of this day is \$5\.00: \$2\.50 spent\.$/);
    expect(screen.getByText('$2.50 of $5.00 spent · $1.00 set aside for what runs · 1 turn without a known amount, estimated at $1.00 · $0.50 left')).toBeTruthy();
    expect(screen.getByText('$12.00 spent · 1 turn without a known amount, estimated at $1.00')).toBeTruthy();
    expect(screen.getByText('3 at most, 1 runs now')).toBeTruthy();
    const rows = screen.getAllByTestId('bot-spend').map(({ textContent }) => textContent);
    expect(rows[0]).toMatch(/^Chat, for ada.*Estimate: \$1\.00 · Actual: \$0\.25$/);
    expect(rows[1]).toMatch(/^Worker, for ada.*Actual: unknown, no receipt with a price$/);
    expect(rows[2]).toMatch(/Actual: still runs$/);
    expect(rows[3]).toMatch(/^Chat, for You.*Actual: \$2\.00It was stopped because the budget was used up\.$/);
  });

  it('sets a budget from the keyboard, and asks for the amount of a turn first', async () => {
    show();
    const open = await screen.findByRole('button', { name: 'Set a budget' });
    expect(screen.getByText('No budget yet, so this bot may spend what its work needs.')).toBeTruthy();
    fireEvent.click(open);
    expect(document.activeElement).toBe(screen.getByLabelText('A day, in USD'));
    fill('A day, in USD', '5');
    fill('Time zone', 'Europe/Berlin');
    fireEvent.submit(screen.getByRole('form', { name: 'Budget' }));
    expect((await screen.findByRole('alert')).textContent).toContain('how much to set aside for each turn');
    expect(posts).toEqual([]);

    fill('Set aside for each turn, in USD', '1');
    fireEvent.submit(screen.getByRole('form', { name: 'Budget' }));
    await screen.findByText('The budget is saved. It counts from the next turn.');
    expect(posts).toMatchObject([{ budget: { dailyUsd: 5, monthlyUsd: null, turnUsd: 1, maxRunning: null, timeZone: 'Europe/Berlin' }, revision: 0 }]);
    expect(screen.queryByRole('form', { name: 'Budget' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change the budget' })).toBeTruthy();
  });

  it('keeps what was typed when somebody else was faster, and replaces theirs only on a second save', async () => {
    limits = { ...LIMITS, budget: { dailyUsd: 5, monthlyUsd: null, turnUsd: 1, maxRunning: null, timeZone: 'UTC' }, revision: 1 };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the budget' }));
    fill('A day, in USD', '8');
    refusal = { status: 409, body: { code: 'stale-revision', error: 'Changed.', revision: 2 } };
    fireEvent.submit(screen.getByRole('form', { name: 'Budget' }));
    const form = screen.getByRole('form', { name: 'Budget' });
    expect((await within(form).findByRole('alert')).textContent).toContain('Somebody changed the budget meanwhile');
    expect((screen.getByLabelText('A day, in USD') as HTMLInputElement).value).toBe('8');
    refusal = null;
    fireEvent.submit(form);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts.map(({ revision }) => revision)).toEqual([1, 2]);
    expect(posts[0].operationId).not.toBe(posts[1].operationId);
  });

  it('shows a viewer who may not change it no form', async () => {
    limits = { ...LIMITS, mayChange: false };
    show();
    await screen.findByText('Only the operator can change it, signed in to this page.');
    expect(screen.queryByRole('button', { name: /budget/i })).toBeNull();
  });

  it('says when Overdeck does not answer, and loads again on request', async () => {
    down = true;
    show();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(UNREACHABLE);
    expect(screen.queryByText('Budget')).toBeNull();
    down = false;
    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: 'Try again' })); });
    await screen.findByRole('button', { name: 'Set a budget' });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
