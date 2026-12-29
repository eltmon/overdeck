/** PAN-7866: settling reservations from reports, verdict files, idleness and confirmed death. */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { LivenessVerdict } from '../../agents/liveness.js';
import { type BudgetFixture, budgetFixture, type FixtureOptions } from './factory-limits-fixture.js';

const probe = vi.hoisted(() => ({ verdict: vi.fn<(id: string) => LivenessVerdict>() }));

vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/liveness.js')>(),
  isAlive: async (id: string) => probe.verdict(id),
}));

const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const MINUTE = 60_000;
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' };
const WORKER = 'agent-demo-1-worker-1';
const model = 'claude-opus-5-5';
let fx: BudgetFixture | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  probe.verdict.mockReset().mockReturnValue(ALIVE);
});

afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  vi.useRealTimers();
});

async function fixture(options: FixtureOptions = {}) {
  fx = await budgetFixture({ enforce: true, reserveUsd: 2, projectBudget: { period: 'day', max_usd: 10 }, ...options });
  const { reconcileBudgetLaunches } = await import('../budget-reconcile.js');
  return Object.assign(fx, { sweep: () => reconcileBudgetLaunches(Date.now(), { idleAge: () => idle }) });
}

let idle: number | null = null;

type Role = 'worker' | 'review' | 'test';

function start(fx: BudgetFixture, id = WORKER, role: Role = 'worker', reviewRunId?: string) {
  return fx.gate.admitAgentRelaunch({ state: { id, role, workspace: '/ws', reviewRunId }, issueId: 'DEMO-1', model });
}

function report(fx: BudgetFixture, at: number, id = WORKER): void {
  const dir = join(fx.home, 'agents', id, 'reports');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '0001.json'), JSON.stringify({ seq: 1, at: new Date(at).toISOString(), status: 'done', body: 'ok' }));
}

function rows(fx: BudgetFixture) {
  return fx.infra.getOverdeckDatabase().prepare('SELECT agent_id AS agent, status, settle_reason AS reason, settled_usd AS usd, settled_at AS at FROM budget_launches ORDER BY rowid').all();
}

const OPEN = { status: 'open', reason: null, usd: null, at: null };

describe('reconcileBudgetLaunches', () => {
  it('settles a crashed worker once, over two sweeps and a reopened database', async () => {
    const fx = await fixture();
    await start(fx);
    probe.verdict.mockReturnValue(DEAD);
    fx.cost('DEMO-1', 1.25, T0 + MINUTE, WORKER);
    vi.setSystemTime(T0 + 4 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]); // inside the launch grace

    vi.setSystemTime(T0 + 5 * MINUTE);
    expect(await fx.sweep()).toEqual([`budget: settled the $2.00 reservation of ${WORKER} (died)`]);
    fx.infra.closeOverdeckDatabase();
    vi.setSystemTime(T0 + 6 * MINUTE);
    expect(await fx.sweep()).toEqual([]);
    expect(rows(fx)).toEqual([{ agent: WORKER, status: 'settled', reason: 'died', usd: 1.25, at: T0 + 5 * MINUTE }]);
  });

  it('keeps the reservation while the probe is unsure', async () => {
    const fx = await fixture();
    await start(fx);
    probe.verdict.mockReturnValue({ alive: false, reason: 'runtime-indeterminate' });
    vi.setSystemTime(T0 + 60 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]);
  });

  it('settles a warm worker a minute after its report, once its cost is recorded', async () => {
    const fx = await fixture();
    await start(fx);
    fx.cost('DEMO-1', 1, T0 + MINUTE, WORKER);
    report(fx, T0 + 2 * MINUTE);
    vi.setSystemTime(T0 + 3 * MINUTE - 1);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]);
    vi.setSystemTime(T0 + 3 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'settled', reason: 'reported', usd: 1 }]);
    // A follow-up message to the warm worker costs more; that is recorded spend.
    fx.cost('DEMO-1', 9, T0 + 3 * MINUTE, WORKER);
    await expect(start(fx, 'agent-demo-1-worker-2')).rejects.toMatchObject({ reasons: ['spend-exhausted'] });
  });

  it('waits ten minutes for the cost of a worker that reported without any', async () => {
    const fx = await fixture();
    await start(fx);
    report(fx, T0 + MINUTE);
    vi.setSystemTime(T0 + 11 * MINUTE - 1);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]);
    vi.setSystemTime(T0 + 11 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'settled', reason: 'reported', usd: 0 }]);
  });

  it('ignores a report from before the reservation', async () => {
    const fx = await fixture();
    report(fx, T0 - MINUTE);
    await start(fx);
    vi.setSystemTime(T0 + 60 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]);
  });

  it('ignores the report of the launch before a relaunch in the same reservation', async () => {
    const fx = await fixture();
    await start(fx);
    report(fx, T0 + MINUTE);
    fx.cost('DEMO-1', 1, T0 + MINUTE, WORKER);
    vi.setSystemTime(T0 + MINUTE + 30_000);
    await start(fx); // before the first report settled it
    vi.setSystemTime(T0 + 60 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toEqual([{ agent: WORKER, ...OPEN }]);
    report(fx, T0 + 58 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'settled', reason: 'reported' }]);
  });

  it('settles a reviewer by its report file of the run', async () => {
    const fx = await fixture();
    const workspace = fx.workspace('DEMO-1');
    const parent = 'agent-demo-1-review';
    await start(fx, parent, 'review', 'run-1');
    const dir = join(workspace, '.pan', 'review', 'run-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'review.md'), 'APPROVED');
    utimesSync(join(dir, 'review.md'), new Date(T0 + MINUTE), new Date(T0 + MINUTE));
    fx.cost('DEMO-1', 0.5, T0 + MINUTE, parent);
    vi.setSystemTime(T0 + 2 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ agent: parent, status: 'settled', reason: 'reported', usd: 0.5 }]);
  });

  it('settles a test agent after ten idle minutes', async () => {
    const fx = await fixture();
    await start(fx, 'agent-demo-1-test', 'test');
    fx.cost('DEMO-1', 0.5, T0 + MINUTE, 'agent-demo-1-test');
    vi.setSystemTime(T0 + 15 * MINUTE);
    idle = 10 * MINUTE;
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'open' }]);
    idle = 11 * MINUTE;
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'settled', reason: 'finished' }]);
    idle = null;
  });

  it('calls a reservation whose agent never started a failed launch', async () => {
    const fx = await fixture();
    await fx.gate.admitDelegatedGroup({ issueId: 'DEMO-1', groupId: WORKER, launch: 'worker', members: [{ agentId: WORKER, role: 'worker', model }] });
    probe.verdict.mockReturnValue(DEAD);
    vi.setSystemTime(T0 + 5 * MINUTE);
    await fx.sweep();
    expect(rows(fx)).toMatchObject([{ status: 'settled', reason: 'launch-failed' }]);
  });

  it('clears a short hold that fits again and keeps an exhausted one', async () => {
    const fx = await fixture();
    fx.cost('DEMO-1', 7);
    await start(fx);
    await expect(start(fx, 'agent-demo-1-worker-2')).rejects.toMatchObject({ reasons: ['reservation-short'] });
    const short = fx.store.listOpenHolds()[0]!;
    await fx.sweep();
    expect(fx.store.listOpenHolds()).toHaveLength(1);

    probe.verdict.mockReturnValue(DEAD);
    vi.setSystemTime(T0 + 5 * MINUTE);
    await fx.sweep();
    expect(fx.store.getHold(short.id)).toMatchObject({ resolvedBy: 'system:fits', resolvedAt: T0 + 5 * MINUTE });

    fx.cost('DEMO-1', 3);
    await expect(start(fx, 'agent-demo-1-worker-3')).rejects.toMatchObject({ reasons: ['spend-exhausted'] });
    vi.setSystemTime(T0 + 60 * MINUTE);
    await fx.sweep();
    expect(fx.store.listOpenHolds()).toMatchObject([{ reason: 'spend-exhausted' }]);
  });

  it('does not count a refused relaunch beside its own reservation', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 6 } });
    const members = [WORKER, 'agent-demo-1-worker-2'].map((agentId) => ({ agentId, role: 'worker' as const, model }));
    const both = () => fx.gate.admitDelegatedGroup({ issueId: 'DEMO-1', groupId: 'g', launch: 'two workers', members });
    await fx.gate.admitDelegatedGroup({ issueId: 'DEMO-1', groupId: 'g', launch: 'a worker', members: members.slice(0, 1) });
    await start(fx, 'agent-demo-1-worker-3');
    fx.cost('DEMO-1', 1, T0, 'agent-other');
    await expect(both()).rejects.toMatchObject({ reasons: ['reservation-short'] });
    // $1.00 more is enough: $4.00 for the two, one of which holds $2.00 already.
    fx.infra.getOverdeckDatabase().prepare("INSERT INTO budget_grants VALUES ('g1', ?, 'usd', 1, 'test', 'room', 0)").run(fx.store.listOpenHolds()[0]!.scopeKey);
    await fx.sweep();
    expect(fx.store.listOpenHolds()).toEqual([]);
    expect(await both()).toMatchObject({ status: 'reserved' });
  });

  it('keeps the hold of an issue whose files cannot be read, and settles the rest', async () => {
    let unreadable = false;
    // Mocked here only: a file-wide mock would keep the modules of the first test's home.
    vi.doMock('../factory-limits-scopes.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../factory-limits-scopes.js')>();
      return {
        ...actual,
        gatherDelegated: (issueId: string, now: number) => {
          if (unreadable) throw new Error('unreadable plan');
          return actual.gatherDelegated(issueId, now);
        },
      };
    });
    onTestFinished(() => { vi.doUnmock('../factory-limits-scopes.js'); });
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 3 } });
    await start(fx);
    await expect(start(fx, 'agent-demo-1-worker-2')).rejects.toMatchObject({ reasons: ['reservation-short'] });
    unreadable = true;
    probe.verdict.mockReturnValue(DEAD);
    vi.setSystemTime(T0 + 5 * MINUTE);
    expect(await fx.sweep()).toEqual([`budget: settled the $2.00 reservation of ${WORKER} (died)`]);
    expect(fx.store.listOpenHolds()).toHaveLength(1);
  });

  it('clears a short hold of a project period that has ended', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 1 } });
    await expect(start(fx)).rejects.toMatchObject({ reasons: ['reservation-short'] });
    vi.setSystemTime(T0 + 24 * 60 * MINUTE);
    await fx.sweep();
    expect(fx.store.listOpenHolds()).toEqual([]);
  });

  it('settles a dead worker before a new launch is checked, without the Deacon', async () => {
    const fx = await fixture({ projectBudget: { period: 'day', max_usd: 2 } });
    await start(fx);
    vi.setSystemTime(T0 + 5 * MINUTE);
    probe.verdict.mockImplementation((id) => (id === WORKER ? DEAD : ALIVE));
    expect((await start(fx, 'agent-demo-1-worker-2')).status).toBe('reserved');
    expect(rows(fx)).toMatchObject([{ agent: WORKER, status: 'settled', reason: 'died' }, { agent: 'agent-demo-1-worker-2', status: 'open' }]);
  });

  it('does nothing with enforcement off', async () => {
    const fx = await fixture({ enforce: undefined });
    expect(await fx.sweep()).toEqual([]);
    expect(probe.verdict).not.toHaveBeenCalled();
    expect(fx.count('budget_launches')).toBe(0);
  });
});
