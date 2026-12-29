/**
 * PAN-6517 D-13, D-14: the budget hold routes. The dashboard auth helpers are
 * mocked; the ledger and the audit log are real, under a temporary OVERDECK_HOME.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  credential: { kind: 'root-session' } as { kind: string } | null,
  auditFails: false,
  reservations: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('../../../../lib/cloister/budget-reservations.js', () => ({ listReservations: mocks.reservations }));

vi.mock('../dashboard-auth.js', () => ({
  rejectUnauthorizedDashboardRequest: vi.fn(() => null),
  rejectUnsafeDashboardMutationRequest: vi.fn(() => null),
  resolveRequestCredential: vi.fn(() => mocks.credential),
}));

vi.mock('../../../../lib/cloister/budget-audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/cloister/budget-audit.js')>();
  return {
    ...actual,
    appendBudgetAudit: vi.fn((entry: Parameters<typeof actual.appendBudgetAudit>[0]) =>
      mocks.auditFails ? Promise.reject(new Error('EACCES')) : actual.appendBudgetAudit(entry)),
  };
});

import { _resetBudgetAuditForTests, readBudgetAudit } from '../../../../lib/cloister/budget-audit.js';
import { runScopeKey } from '../../../../lib/cloister/factory-limits.js';
import { budgetDatabase, type LaunchScope, reserveRun } from '../../../../lib/cloister/factory-limits-store.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { isListedHold } from '../../services/budget-hold-list.js';
import { budgetsRouteLayer } from '../budgets.js';

let home: string;
const savedHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = join(tmpdir(), `pan-6517-routes-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  _resetBudgetAuditForTests();
  mocks.credential = { kind: 'root-session' };
  mocks.auditFails = false;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST', path: string, body?: unknown) {
  const init = body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(budgetsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: text ? JSON.parse(text) as Record<string, unknown> : null };
}

function hold(issueId: string, kind: 'spend' | 'unpriced' | 'unreadable'): string {
  const scope: LaunchScope = { kind: 'run', key: runScopeKey(issueId), limits: { ok: true, limits: { max_usd: 1 } }, spend: { kind: 'issue', issueId } };
  const scopes = [kind === 'unreadable' ? { ...scope, limits: { ok: false as const, field: 'max_usd' } } : scope];
  const attempt = { runKey: runScopeKey(issueId), issueId, projectKey: 'demo', agentId: `agent-${issueId.toLowerCase()}`, model: kind === 'unpriced' ? 'mystery' : null };
  const result = reserveRun(scopes, attempt, kind === 'spend' ? 2 : 0, Date.now(), { isPriced: () => false });
  if (result.status !== 'paused') throw new Error(`expected a pause, got ${result.status}`);
  return result.holds[0]!.holdId;
}

function count(table: string, where = '1 = 1'): number {
  return (budgetDatabase(getOverdeckDatabase()).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

describe('budget hold routes', () => {
  it('registers both routes as admin', () => {
    expect(requiredScopeFor('GET', '/api/budgets/holds')).toBe('admin');
    expect(requiredScopeFor('POST', '/api/budgets/holds/h1/resume')).toBe('admin');
  });

  it('refuses an agent token on both routes', async () => {
    const id = hold('DEMO-1', 'spend');
    mocks.credential = { kind: 'agent-token' };
    expect((await call('GET', '/api/budgets/holds')).status).toBe(403);
    const refused = await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 5 }, reason: 'x' });
    expect(refused).toEqual({ status: 403, json: { error: 'Budget holds can only be resumed by the operator' } });
    expect(count('budget_grants')).toBe(0);
  });

  it('lists open holds in the D-14 shape', async () => {
    const id = hold('DEMO-1', 'spend');
    const listed = await call('GET', '/api/budgets/holds');
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({ holds: [expect.objectContaining({
      id, issueId: 'DEMO-1', projectKey: 'demo', scope: 'run', scopeKey: 'run:DEMO-1', reason: 'spend-exhausted',
      detail: expect.objectContaining({ metric: 'usd', settled: 0, inFlight: 0, limit: 1, estimate: 2 }),
    })] });
  });

  it('answers the reservations beside the holds, to a root credential only (PAN-7866)', async () => {
    const row = { id: 'l1', agentId: 'agent-demo-1-worker-1', estimateUsd: 5, recordedUsd: 1.2 };
    mocks.reservations.mockResolvedValueOnce([row]);
    expect((await call('GET', '/api/budgets/holds?reservations=1')).json).toEqual({ holds: [], reservations: [row] });
    mocks.reservations.mockClear();
    expect((await call('GET', '/api/budgets/holds')).json).toEqual({ holds: [] }); // a poll of the holds probes no agent
    mocks.credential = { kind: 'agent-token' };
    expect((await call('GET', '/api/budgets/holds?reservations=1')).status).toBe(403);
    expect(mocks.reservations).not.toHaveBeenCalled();
  });

  it('resumes a spend hold with one grant, one resolved hold and one audit line', async () => {
    const id = hold('DEMO-1', 'spend');
    const resumed = await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 5 }, reason: '  more room  ' });
    expect(resumed.status).toBe(200);
    expect(resumed.json).toMatchObject({ resolved: [id], grants: [{ metric: 'usd', amount: 5, grantedBy: 'operator:dashboard', reason: 'more room' }], next: 'Start the issue again to continue.' });
    expect(count('budget_grants')).toBe(1);
    expect(count('budget_holds', 'resolved_at IS NULL')).toBe(0);
    expect(await readBudgetAudit()).toEqual([expect.objectContaining({ seq: 1, holdId: id, reasons: ['spend-exhausted'], add: { usd: 5 }, by: 'operator:dashboard', reason: 'more room' })]);

    const again = await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 5 }, reason: 'again' });
    expect(again.status).toBe(409);
    expect(count('budget_grants')).toBe(1);
    expect(await readBudgetAudit()).toHaveLength(1);
  });

  it('records an internal-token resume as the CLI', async () => {
    const id = hold('DEMO-1', 'spend');
    mocks.credential = { kind: 'internal-token' };
    const resumed = await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 1 }, reason: 'cli' });
    expect(resumed.json).toMatchObject({ grants: [{ grantedBy: 'operator:cli' }] });
  });

  it('answers 404, 400 and 500 without changing anything', async () => {
    expect((await call('POST', '/api/budgets/holds/h-missing/resume', { reason: 'x' })).status).toBe(404);
    const id = hold('DEMO-1', 'spend');
    expect((await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 5 } })).status).toBe(400);
    expect((await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 0 }, reason: 'x' })).status).toBe(400);
    expect((await call('POST', `/api/budgets/holds/${id}/resume`, { add: { minutes: 5 }, reason: 'x' })).json).toMatchObject({ code: 'add-required' });
    mocks.auditFails = true;
    expect((await call('POST', `/api/budgets/holds/${id}/resume`, { add: { usd: 5 }, reason: 'x' })).status).toBe(500);
    expect(count('budget_grants')).toBe(0);
    expect(count('budget_holds', 'resolved_at IS NULL')).toBe(1);
  });

  it('needs allowUnpriced for a pricing hold and only a reason for an unreadable one', async () => {
    const unpriced = hold('DEMO-1', 'unpriced');
    expect((await call('POST', `/api/budgets/holds/${unpriced}/resume`, { add: { usd: 5 }, reason: 'x' })).json).toMatchObject({ code: 'add-required' });
    expect((await call('POST', `/api/budgets/holds/${unpriced}/resume`, { allowUnpriced: true, reason: 'priced elsewhere' })).json)
      .toMatchObject({ grants: [{ metric: 'unpriced', amount: 1 }] });
    const unreadable = hold('DEMO-2', 'unreadable');
    const resumed = await call('POST', `/api/budgets/holds/${unreadable}/resume`, { reason: 'fixed the file' });
    expect(resumed).toMatchObject({ status: 200, json: { resolved: [unreadable], grants: [] } });
  });

  it('lists a project hold only in its current period', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    expect(isListedHold({ kind: 'project', scopeKey: 'project:demo:2026-12-14' }, now, { period: 'day', max_usd: 5 })).toBe(true);
    expect(isListedHold({ kind: 'project', scopeKey: 'project:demo:2026-12-13' }, now, { period: 'day', max_usd: 5 })).toBe(false);
    expect(isListedHold({ kind: 'project', scopeKey: 'project:demo:2026-12-14' }, now, undefined)).toBe(false);
    expect(isListedHold({ kind: 'project', scopeKey: 'project:demo:2026-12-14' }, now, { period: 'day', max_minutes: 5 })).toBe(true);
    expect(isListedHold({ kind: 'run', scopeKey: 'run:DEMO-1' }, now, undefined)).toBe(true);
  });
});
