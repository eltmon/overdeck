/** PAN-6517: admitWorkLaunch, preflightWorkLaunch and budgetPreflightResponse. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOOK_ID, type BudgetFixture, budgetFixture } from './factory-limits-fixture.js';

const T0 = Date.parse('2026-12-14T12:00:00.000Z');
let fx: BudgetFixture | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  vi.useRealTimers();
});

describe('factory-limits-gate', () => {
  it('allows every launch with enforcement unset and writes nothing', async () => {
    fx = await budgetFixture({ book: { issues: ['DEMO-1'], budget: { max_usd: 1 } } });
    fx.cost('DEMO-1', 50);
    const workspace = fx.workspace('DEMO-1', { budget: { max_usd: 1 } });
    expect(fx.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace, model: 'claude-opus-5-5' })).toEqual({ status: 'allowed' });
    expect(fx.gate.budgetPreflightResponse({ issueId: 'DEMO-1', workspace })).toBeNull();
    expect(fx.count('budget_attempts')).toBe(0);
    expect(fx.count('budget_holds')).toBe(0);
  });

  it('allows a launch with enforcement on but no limit anywhere, inserting no rows', async () => {
    fx = await budgetFixture({ enforce: true, reserveUsd: 2, book: { issues: ['DEMO-1'] } });
    const workspace = fx.workspace('DEMO-1');
    expect(fx.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace, model: 'claude-opus-5-5' })).toEqual({ status: 'allowed' });
    expect(fx.count('budget_attempts')).toBe(0);
    expect(fx.count('budget_scopes')).toBe(0);
  });

  it('pauses a malformed pinned budget as limits-unreadable', async () => {
    fx = await budgetFixture({ enforce: true });
    const workspace = fx.workspace('DEMO-1', { budget: 'garbage' });
    let error: unknown;
    try {
      fx.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(fx.gate.BudgetPausedError);
    expect((error as InstanceType<typeof fx.gate.BudgetPausedError>).reasons).toEqual(['limits-unreadable']);
    expect((error as Error).message).toContain('DEMO-1 is paused by its run budget (the run budget is invalid: plan.metadata.workflow.resolved.budget)');
  });

  it('pauses an invalid workflow pin and an invalid project budget', async () => {
    fx = await budgetFixture({ enforce: true, projectBudget: { period: 'week', max_minutes: 5 } });
    const workspace = fx.workspace('DEMO-1', 'invalid-pin');
    expect(() => fx!.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace })).toThrow(fx.gate.BudgetPausedError);
    const holds = fx.store.listOpenHolds();
    expect(holds.map((hold) => [hold.kind, hold.reason, hold.detail.field]).sort()).toEqual([
      ['project', 'limits-unreadable', 'budget.max_minutes'],
      ['run', 'limits-unreadable', 'plan.metadata.workflow'],
    ]);
    expect(holds.find((hold) => hold.kind === 'project')?.scopeKey).toBe('project:demo:2026-12-14');
  });

  // PAN-6605: ENG-1 costs $4 and OPS-1 $7, so the two together would pass the limit of $10.
  it.each([
    [['ENG', 'OPS'], 'ENG-1', 'OPS-1', 'ENG-2'],
    [['US', 'DE'], 'US100', 'DE100', 'US101'],
  ])('counts only the prefix of the issue that starts for a project with the prefixes %j', async (issuePrefixes, own, other, started) => {
    fx = await budgetFixture({ enforce: true, issuePrefixes, projectBudget: { period: 'day', max_usd: 10 } });
    fx.cost(own, 4);
    fx.cost(other, 7);
    const workspace = fx.workspace(started);
    expect(fx.gate.preflightWorkLaunch({ issueId: started, workspace })).toEqual({ status: 'allowed' });
    fx.cost(own, 7);
    expect(() => fx!.gate.preflightWorkLaunch({ issueId: started, workspace })).toThrow('spent $11.00');
  });

  it('counts only the tickets at home in the project when another one shares its prefix (PAN-7807)', async () => {
    fx = await budgetFixture({
      enforce: true, projectBudget: { period: 'day', max_usd: 10 },
      sharedWith: { key: 'lib', homes: { 'DEMO-1': 'demo', 'DEMO-2': 'demo', 'DEMO-6': 'lib' } },
    });
    fx.cost('DEMO-1', 4);
    fx.cost('DEMO-6', 50);
    fx.cost('DEMO-7', 50);
    const workspace = fx.workspace('DEMO-2');
    expect(fx.gate.preflightWorkLaunch({ issueId: 'DEMO-2', workspace })).toEqual({ status: 'allowed' });
    fx.cost('DEMO-1', 7);
    expect(() => fx!.gate.preflightWorkLaunch({ issueId: 'DEMO-2', workspace })).toThrow('spent $11.00');
  });

  it('reserves an attempt with the plan uid and the book', async () => {
    fx = await budgetFixture({ enforce: true, reserveUsd: 2, book: { issues: ['DEMO-1'], budget: { max_usd: 10 } } });
    const workspace = fx.workspace('DEMO-1');
    expect(fx.gate.admitWorkLaunch({ issueId: 'demo-1', agentId: 'agent-demo-1', workspace, model: 'claude-opus-5-5' })).toEqual({ status: 'reserved', attemptId: 'run:DEMO-1#1' });
    expect(fx.infra.getOverdeckDatabase().prepare('SELECT plan_uid, project_key, book_key, estimate_usd FROM budget_attempts').get())
      .toEqual({ plan_uid: 'uid-demo-1', project_key: 'demo', book_key: `book:demo:${BOOK_ID}`, estimate_usd: 2 });
  });

  it('budgetPreflightResponse refuses an exhausted book with 409 and a hold, without an attempt', async () => {
    fx = await budgetFixture({ enforce: true, reserveUsd: 2, book: { issues: ['DEMO-1', 'DEMO-2'], budget: { max_usd: 10 } } });
    expect(fx.gate.admitWorkLaunch({ issueId: 'DEMO-2', agentId: 'agent-demo-2', workspace: fx.workspace('DEMO-2'), model: 'claude-opus-5-5' }).status).toBe('reserved');
    fx.cost('DEMO-2', 9);
    const response = fx.gate.budgetPreflightResponse({ issueId: 'DEMO-1', workspace: fx.workspace('DEMO-1') });
    const holds = fx.store.listOpenHolds();
    expect(holds).toHaveLength(1);
    expect(response).toEqual({
      status: 409,
      body: expect.objectContaining({ success: false, code: 'budget-paused', budgetPaused: true, holdIds: [holds[0]!.id], reasons: ['spend-exhausted'] }),
    });
    expect(response?.body.error).toContain('spent $9.00 plus $0.00 in flight of $10.00');
    expect(fx.count('budget_attempts', "issue_id = 'DEMO-1'")).toBe(0);
  });

  it('preflight with a given plan document skips pricing and reserves nothing', async () => {
    fx = await budgetFixture({ enforce: true });
    const workspace = fx.workspace('DEMO-1', { budget: { max_usd: 5 } });
    const { readWorkspacePlanSync } = await import('../../xbrief/io.js');
    const planDoc = readWorkspacePlanSync(workspace);
    expect(planDoc).not.toBeNull();
    expect(fx.gate.preflightWorkLaunch({ issueId: 'DEMO-1', workspace, planDoc })).toEqual({ status: 'allowed' });
    expect(fx.count('budget_attempts')).toBe(0);
    expect(() => fx!.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace, model: 'no-such-model-xyz' })).toThrow('model no-such-model-xyz has no price');
  });

  it('refuses with BudgetLedgerUnavailableError and a 503 body when reserve_usd is invalid', async () => {
    fx = await budgetFixture({ enforce: true, reserveUsd: -1 });
    const workspace = fx.workspace('DEMO-1');
    expect(() => fx!.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace })).toThrow(fx.gate.BudgetLedgerUnavailableError);
    expect(fx.gate.budgetPreflightResponse({ issueId: 'DEMO-1', workspace })).toMatchObject({ status: 503, body: { code: 'budget-ledger-unavailable', budgetPaused: false } });
  });
});
