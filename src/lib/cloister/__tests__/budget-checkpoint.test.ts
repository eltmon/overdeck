/** PAN-7866: one checkpoint request to each live worker when the time budget of its run or book is used up. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LivenessVerdict } from '../../agents/liveness.js';
import { BOOK_ID, type BudgetFixture, budgetFixture } from './factory-limits-fixture.js';

const activity = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: activity.emit }));

const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const MINUTE = 60_000;
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' };
const model = 'claude-opus-5-5';
const [W1, W2] = ['agent-demo-1-worker-1', 'agent-demo-1-worker-2'] as const;
const deliver = vi.fn<(id: string, message: string) => Promise<string | null>>();
let fx: BudgetFixture | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  activity.emit.mockReset();
  deliver.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  vi.useRealTimers();
});

/** A run (or a book) of 60 minutes with its work agent, a reviewer and two workers, all started at T0. */
async function running(scope: 'run' | 'book' = 'run'): Promise<BudgetFixture> {
  fx = await budgetFixture({ enforce: true, reserveUsd: 2, ...(scope === 'book' ? { book: { issues: ['DEMO-1'], budget: { max_minutes: 60 } } } : {}) });
  const workspace = fx.workspace('DEMO-1', scope === 'run' ? { budget: { max_minutes: 60 } } : undefined);
  fx.gate.admitWorkLaunch({ issueId: 'DEMO-1', agentId: 'agent-demo-1', workspace, model });
  for (const [id, role] of [['agent-demo-1-review', 'review'], [W1, 'worker'], [W2, 'worker']] as const) {
    await fx.gate.admitAgentRelaunch({ state: { id, role, workspace }, issueId: 'DEMO-1', model });
  }
  return fx;
}

async function tick(minutes: number, verdict: LivenessVerdict = ALIVE): Promise<string[]> {
  vi.setSystemTime(T0 + minutes * MINUTE);
  const { requestBudgetCheckpoints } = await import('../budget-checkpoint.js');
  return requestBudgetCheckpoints(Date.now(), { probe: async () => verdict, deliver });
}

async function stateOf(id: string, verdict: LivenessVerdict = ALIVE): Promise<string> {
  const { checkpointState } = await import('../budget-checkpoint.js');
  const { openLaunchOf } = await import('../budget-launches.js');
  return checkpointState(openLaunchOf(id)!, verdict);
}

function report(fx: BudgetFixture, id: string, minutes: number): void {
  const dir = join(fx.home, 'agents', id, 'reports');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '0001.json'), JSON.stringify({ seq: 1, at: new Date(T0 + minutes * MINUTE).toISOString(), status: 'blocked', body: 'half' }));
}

describe('requestBudgetCheckpoints', () => {
  it.each(['run', 'book'] as const)('asks each live worker once when the time of its %s is used up', async (scope) => {
    const fx = await running(scope);
    await tick(59);
    expect(deliver).not.toHaveBeenCalled();
    expect(await stateOf(W1)).toBe('not-due');

    for (let minute = 60; minute < 70; minute++) await tick(minute);
    fx.infra.closeOverdeckDatabase();
    await tick(71);

    expect(deliver.mock.calls.map(([id]) => id)).toEqual([W1, W2]);
    expect(deliver.mock.calls[0]![1]).toBe('The time budget of DEMO-1 is used up. Commit your work now, then run: pan worker report agent-demo-1-worker-1 --file <file> --status blocked, with what is done and what is left. Then stop. Overdeck does not stop you.');
    expect(activity.emit).toHaveBeenCalledTimes(1);
    expect(activity.emit.mock.calls[0]![0]).toMatchObject({ issueId: 'DEMO-1', audience: 'feed' });
    expect(scope === 'book' ? fx.count('budget_launches', `book_key LIKE '%${BOOK_ID}'`) : 3).toBe(3);
  });

  it('leaves a worker that ignores the request running, and tells how it ended', async () => {
    const fx = await running();
    await tick(60);
    await tick(120);
    expect(fx.count('budget_launches', "status = 'open'")).toBe(3);
    expect(await stateOf(W1)).toBe('requested');
    expect(await stateOf(W1, DEAD)).toBe('stopped');
    report(fx, W1, 121);
    expect(await stateOf(W1)).toBe('reported');
  });

  it('asks neither a worker that reported before the deadline nor a dead one', async () => {
    const fx = await running();
    report(fx, W1, 30);
    report(fx, W2, 30);
    await tick(60);
    expect(deliver).not.toHaveBeenCalled();
    expect(activity.emit).not.toHaveBeenCalled();
  });

  it('does not ask a worker that is not confirmed alive', async () => {
    await running();
    await tick(60, { alive: false, reason: 'runtime-indeterminate' });
    expect(deliver).not.toHaveBeenCalled();
    await tick(61);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('tries a failed delivery three times and stores the error', async () => {
    const fx = await running();
    deliver.mockImplementation(async (id) => {
      if (id === W1) throw new Error('pane is busy');
      return 'pane is gone';
    });
    for (let minute = 60; minute < 70; minute++) await tick(minute);
    expect(deliver.mock.calls.filter(([id]) => id === W1)).toHaveLength(3);
    expect(deliver.mock.calls.filter(([id]) => id === W2)).toHaveLength(3);
    expect(await stateOf(W1)).toBe('undelivered');
    expect(fx.count('budget_launches', "checkpoint_error = 'pane is busy'")).toBe(1);
    expect(activity.emit).toHaveBeenCalledTimes(1);
  });

  it('asks again at the deadline that granted minutes give', async () => {
    const fx = await running();
    await tick(60);
    fx.infra.getOverdeckDatabase().prepare("INSERT INTO budget_grants VALUES ('g1', 'run:DEMO-1', 'minutes', 30, 'test', 'more', 0)").run();
    await tick(89);
    expect(await stateOf(W1)).toBe('not-due');
    expect(deliver).toHaveBeenCalledTimes(2);
    await tick(90);
    await tick(91);
    expect(deliver).toHaveBeenCalledTimes(4);
    expect(await stateOf(W1)).toBe('requested');
  });
});
