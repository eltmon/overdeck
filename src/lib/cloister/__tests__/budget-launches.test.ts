/** PAN-7866: group reservations of workers and specialists beside the work agent's attempts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type BudgetFixture, budgetFixture, type FixtureOptions } from './factory-limits-fixture.js';

// Every agent counts as alive, so the sweep before an admission settles nothing here (budget-reconcile.test.ts).
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/liveness.js')>(),
  isAlive: vi.fn(async () => ({ alive: true, paneAlive: true })),
}));

const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const MINUTE = 60_000;
const model = 'claude-opus-5-5';
const REVIEWERS = ['', '-security', '-correctness', '-performance', '-requirements'].map((lane) => `agent-demo-1-review${lane}`);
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

async function fixture(options: FixtureOptions = {}): Promise<BudgetFixture> {
  fx = await budgetFixture({ enforce: true, reserveUsd: 2, ...options });
  return fx;
}

function work(fx: BudgetFixture, issueId = 'DEMO-1') {
  return fx.gate.admitWorkLaunch({ issueId, agentId: `agent-${issueId.toLowerCase()}`, workspace: fx.workspace(issueId), model });
}

function worker(fx: BudgetFixture, id: string, issueId = 'DEMO-1') {
  return fx.gate.admitAgentRelaunch({ state: { id, role: 'worker', workspace: '/worktree' }, issueId, model });
}

function review(fx: BudgetFixture, groupId = 'run-1', agents = REVIEWERS) {
  return fx.gate.admitDelegatedGroup({
    issueId: 'DEMO-1', groupId, launch: `the review (${agents.length} reviewers)`,
    members: agents.map((agentId) => ({ agentId, role: 'review' as const, model })),
  });
}

function launches(fx: BudgetFixture) {
  return fx.infra.getOverdeckDatabase().prepare('SELECT agent_id AS agent, status, settle_reason AS reason, launched_at AS launchedAt FROM budget_launches ORDER BY rowid').all();
}

async function refusal(run: Promise<unknown>, fx: BudgetFixture) {
  const err = await run.then(() => null, (error: unknown) => error);
  expect(err).toBeInstanceOf(fx.gate.BudgetPausedError);
  return err as InstanceType<BudgetFixture['gate']['BudgetPausedError']>;
}

describe('delegated launches', () => {
  it('lets only one of two workers take the last reservation', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    fx.cost('DEMO-1', 8);
    expect((await worker(fx, 'agent-demo-1-worker-1')).status).toBe('reserved');
    const err = await refusal(worker(fx, 'agent-demo-1-worker-2'), fx);
    expect(err.reasons).toEqual(['reservation-short']);
    expect(launches(fx)).toEqual([{ agent: 'agent-demo-1-worker-1', status: 'open', reason: null, launchedAt: T0 }]);
  });

  it('reserves no member of a group that fits only in part, and says what is missing', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    fx.cost('DEMO-1', 4);
    const err = await refusal(review(fx), fx);
    expect(fx.count('budget_launches')).toBe(0);
    const holds = fx.store.listOpenHolds();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ reason: 'reservation-short', detail: { estimate: 10, launch: 'the review (5 reviewers)', launchRole: 'review' } });
    expect(err.message).toBe('DEMO-1 cannot start the review (5 reviewers): its project budget is $4.00 short (needs $10.00, $6.00 of $10.00 is free). '
      + `Nothing was started. An operator adds budget in Needs you, or with: pan cost resume ${holds[0]!.id} --add-usd 4 --reason "<why>"`);
  });

  it('keeps the work agent\'s reservation when a worker of the same issue spends', async () => {
    const book = { issues: ['DEMO-1', 'DEMO-2'], budget: { max_usd: 8 } };
    const fx = await fixture({ book });
    expect(work(fx).status).toBe('reserved');
    await worker(fx, 'agent-demo-1-worker-1');
    vi.setSystemTime(T0 + MINUTE);
    fx.cost('DEMO-1', 1.5, Date.now(), 'agent-demo-1-worker-1');
    // $1.50 recorded, $2 for the work agent and $0.50 for the worker still in flight: exactly $4 of $8 is free.
    expect(work(fx, 'DEMO-2').status).toBe('reserved');
    const err = await refusal(review(fx, 'run-1', REVIEWERS.slice(0, 2)), fx);
    expect(err.holds[0]?.detail).toMatchObject({ settled: 1.5, inFlight: 4.5, limit: 8, estimate: 4 });
  });

  it('evaluates a work launch with the open delegated reservations', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 5 } });
    expect(work(fx).status).toBe('reserved');
    await worker(fx, 'agent-demo-1-worker-1');
    expect(() => work(fx, 'DEMO-2')).toThrow('spent $0.00 plus $4.00 in flight of $5.00');
  });

  it('lets a crashed member that holds the last dollars start again in its own reservation', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10, max_retries: 0 } });
    fx.cost('DEMO-1', 8, T0 - MINUTE);
    await worker(fx, 'agent-demo-1-worker-1');
    vi.setSystemTime(T0 + 10 * MINUTE);
    fx.cost('DEMO-1', 0.5, Date.now(), 'agent-demo-1-worker-1');
    expect((await worker(fx, 'agent-demo-1-worker-1')).status).toBe('reserved');
    expect(launches(fx)).toEqual([{ agent: 'agent-demo-1-worker-1', status: 'open', reason: null, launchedAt: T0 + 10 * MINUTE }]);
    expect(fx.count('budget_attempts')).toBe(0);
  });

  it('admits a reserved member without a second check, but still wants a price for its model', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    await review(fx);
    expect(launches(fx)).toHaveLength(5);
    // The limit is reached while the lanes start; the reserved group still starts whole.
    fx.cost('DEMO-1', 10);
    const lane = { id: REVIEWERS[4]!, role: 'review', workspace: '/ws', reviewRunId: 'run-1' };
    expect((await fx.gate.admitAgentRelaunch({ state: lane, issueId: 'DEMO-1', model })).status).toBe('reserved');
    expect((await refusal(fx.gate.admitAgentRelaunch({ state: lane, issueId: 'DEMO-1', model: 'no-such-model-xyz' }), fx)).reasons).toEqual(['pricing-unknown']);
    expect(launches(fx)).toHaveLength(5);
    // Once the grace has passed, a relaunch is checked like any other.
    fx.store.resolveHold(fx.store.listOpenHolds()[0]!.id, [], 'operator:cli', 'test', Date.now());
    vi.setSystemTime(T0 + fx.store.LAUNCH_GRACE_MS);
    expect((await refusal(fx.gate.admitAgentRelaunch({ state: lane, issueId: 'DEMO-1', model }), fx)).reasons).toEqual(['spend-exhausted']);
  });

  it('supersedes the reservations of an earlier group', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    await review(fx, 'run-1');
    await review(fx, 'run-2');
    expect(fx.count('budget_launches', "status = 'open' AND group_id = 'run-2'")).toBe(5);
    expect(fx.count('budget_launches', "status = 'settled' AND settle_reason = 'superseded' AND group_id = 'run-1'")).toBe(5);
  });

  it('does not pause a work launch with a short hold, and clears the hold once the launch fits', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 9 } });
    await refusal(review(fx), fx);
    // A smaller refusal later keeps the amount an operator has to cover.
    await worker(fx, 'agent-demo-1-worker-1');
    await refusal(review(fx, 'run-1', REVIEWERS.slice(0, 4)), fx);
    expect(fx.store.listOpenHolds()).toMatchObject([{ detail: { estimate: 10 } }]);
    expect(work(fx).status).toBe('reserved');

    const hold = fx.store.listOpenHolds()[0]!;
    fx.infra.getOverdeckDatabase().prepare("INSERT INTO budget_grants VALUES ('g1', ?, 'usd', 20, 'test', 'room', 0)").run(hold.scopeKey);
    // The sweep before the next delegated launch finds that the refused review fits now.
    await worker(fx, 'agent-demo-1-worker-2');
    expect(fx.store.getHold(hold.id)).toMatchObject({ resolvedBy: 'system:fits' });
  });

  it.each([1, 3])('keeps a refused review named when a worker needing as much or more is refused too (max $%d)', async (maxUsd) => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: maxUsd } });
    if (maxUsd === 3) await worker(fx, 'agent-demo-1-worker-1');
    await refusal(review(fx, 'run-1', REVIEWERS.slice(0, 1)), fx);
    await refusal(worker(fx, 'agent-demo-1-worker-2'), fx);
    expect(fx.store.listOpenHolds()).toMatchObject([{ detail: { estimate: 2, launch: 'the review (1 reviewers)', launchRole: 'review' } }]);
    await refusal(fx.gate.admitDelegatedGroup({
      issueId: 'DEMO-1', groupId: 'g', launch: 'two workers', members: ['agent-demo-1-worker-3', 'agent-demo-1-worker-4'].map((agentId) => ({ agentId, role: 'worker', model })),
    }), fx);
    expect(fx.store.listOpenHolds()).toMatchObject([{ detail: { estimate: 4, launch: 'two workers', launchRole: 'review' } }]);
  });

  it('clears a short hold when the refused group itself is reserved', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 6 } });
    await review(fx, 'run-1', REVIEWERS.slice(0, 2));
    await worker(fx, 'agent-demo-1-worker-1');
    await refusal(review(fx, 'run-1', REVIEWERS.slice(0, 3)), fx);
    const hold = fx.store.listOpenHolds()[0]!;
    expect(hold.detail.estimate).toBe(6);
    fx.infra.getOverdeckDatabase().prepare("UPDATE budget_launches SET status = 'settled' WHERE role = 'worker'").run();
    // A hold without its agents: the sweep counts the two open reservations beside the $6.00, the group does not count its own.
    fx.infra.getOverdeckDatabase().prepare("UPDATE budget_holds SET detail_json = json_remove(detail_json, '$.agentIds')").run();
    await review(fx, 'run-1', REVIEWERS.slice(0, 3));
    expect(fx.store.getHold(hold.id)).toMatchObject({ resolvedBy: 'system:reserved' });
  });

  it('pauses the whole scope when recorded spend has reached the limit', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    fx.cost('DEMO-1', 10);
    const err = await refusal(worker(fx, 'agent-demo-1-worker-1'), fx);
    expect(err.reasons).toEqual(['spend-exhausted']);
    expect(err.message).toContain('DEMO-1 cannot start worker agent-demo-1-worker-1: its project budget is $2.00 short (needs $2.00, $0.00 of $10.00 is free)');
    // Another issue's work launch is paused in the words of the budget, not of the worker.
    expect(() => work(fx, 'DEMO-2')).toThrow('DEMO-2 is paused by its project budget (spent $10.00 plus $0.00 in flight of $10.00)');
  });

  it('names the exact command when the time is used up', async () => {
    const fx = await fixture();
    fx.workspace('DEMO-1', { budget: { max_minutes: 30 } });
    await worker(fx, 'agent-demo-1-worker-1');
    vi.setSystemTime(T0 + 31 * MINUTE);
    expect((await refusal(worker(fx, 'agent-demo-1-worker-2'), fx)).message)
      .toMatch(/it is paused by its run budget \(31 of 30 minutes used\)\. Nothing was started\. .* pan cost resume h\w+ --add-minutes 2 --reason/);
  });

  it('gives back the reservation of a failed launch only when its agent is confirmed dead', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 10 } });
    await review(fx, 'run-1', REVIEWERS.slice(0, 3));
    const verdicts = { [REVIEWERS[0]!]: { alive: true, paneAlive: true }, [REVIEWERS[1]!]: { alive: false, reason: 'runtime-indeterminate' } } as const;
    const probe = async (id: string) => verdicts[id] ?? { alive: false as const, reason: 'no-session' as const };
    await fx.gate.releaseUnlaunched('run-1', probe);
    await fx.gate.releaseUnlaunched('run-1', probe);
    expect(launches(fx).map((row) => (row as { status: string }).status)).toEqual(['open', 'open', 'settled']);
    expect(fx.count('budget_launches', "settle_reason = 'launch-failed'")).toBe(1);
  });

  it('checks no slot, strike or plan agent', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 1 } });
    fx.cost('DEMO-1', 5);
    for (const state of [{ role: 'work', slotIndex: 1, slotItemId: 'a' }, { role: 'strike' }, { role: 'plan' }, { role: 'flywheel' }]) {
      expect(await fx.gate.admitAgentRelaunch({ state: { id: 'agent-x', workspace: '/ws', ...state }, issueId: 'DEMO-1', model })).toEqual({ status: 'allowed' });
    }
    expect(fx.count('budget_holds')).toBe(0);
  });

  it('writes nothing with enforcement off, and refuses without a hold when the ledger is unreadable', async () => {
    let fx = await fixture({ enforce: undefined, projectBudget: { period: 'day', max_usd: 1 } });
    fx.cost('DEMO-1', 5);
    expect(await worker(fx, 'agent-demo-1-worker-1')).toEqual({ status: 'allowed' });
    expect(await review(fx)).toEqual({ status: 'allowed' });
    for (const table of ['budget_launches', 'budget_holds', 'budget_scopes']) expect(fx.count(table)).toBe(0);
    fx.cleanup();

    fx = await fixture({ reserveUsd: -1 });
    await expect(worker(fx, 'agent-demo-1-worker-1')).rejects.toBeInstanceOf(fx.gate.BudgetLedgerUnavailableError);
    expect(fx.count('budget_holds')).toBe(0);
  });
});
