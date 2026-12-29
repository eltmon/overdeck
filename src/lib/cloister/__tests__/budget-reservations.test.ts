/** PAN-7866: what the CLI, the agent tools and the dashboard show of the ledger. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LivenessVerdict } from '../../agents/liveness.js';
import { type BudgetFixture, budgetFixture } from './factory-limits-fixture.js';

const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const HOUR = 60 * 60_000;
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' };
const model = 'claude-opus-5-5';
const [W1, W2] = ['agent-demo-1-worker-1', 'agent-demo-1-worker-2'] as const;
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

/** Two workers with $5 each, under a run of 60 minutes; the first one has recorded $1.20. */
async function running(enforce = true) {
  const budget = await budgetFixture({ enforce, reserveUsd: 5 });
  fx = budget;
  const workspace = budget.workspace('DEMO-1', { budget: { max_usd: 50, max_minutes: 60 } });
  for (const id of [W1, W2]) await budget.gate.admitAgentRelaunch({ state: { id, role: 'worker', workspace }, issueId: 'DEMO-1', model });
  budget.cost('DEMO-1', 1.2, T0 + 1_000, W1);
  return { budget, view: await import('../budget-reservations.js') };
}

describe('listReservations', () => {
  it('keeps the estimate and the recorded cost apart and names the state of each agent', async () => {
    const { view } = await running();
    const probe = vi.fn(async (id: string) => (id === W1 ? ALIVE : DEAD));
    const rows = await view.listReservations(T0 + 2_000, probe);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.agentId === W1)).toMatchObject({
      issueId: 'DEMO-1', role: 'worker', estimateUsd: 5, recordedUsd: 1.2, heldUsd: 3.8, status: 'open', settleReason: null,
      agentState: 'running', checkpoint: 'not-due', checkpointAt: null, deadlineAt: '2026-12-14T13:00:00.000Z',
      reservedAt: '2026-12-14T12:00:00.000Z', settledAt: null,
    });
    expect(rows.find((row) => row.agentId === W2)).toMatchObject({ recordedUsd: 0, heldUsd: 5, agentState: 'stopped' });
  });

  it('lists a settled reservation with its reason for 24 hours, after the open ones', async () => {
    const { view } = await running();
    const { openLaunchOf, settleLaunch } = await import('../budget-launches.js');
    const { budgetDatabase } = await import('../factory-limits-store.js');
    settleLaunch(budgetDatabase(), openLaunchOf(W1)!, 'reported', T0 + HOUR);

    const rows = await view.listReservations(T0 + 24 * HOUR, async () => ALIVE);
    expect(rows.map((row) => [row.agentId, row.status])).toEqual([[W2, 'open'], [W1, 'settled']]);
    expect(rows[1]).toMatchObject({ settleReason: 'reported', recordedUsd: 1.2, heldUsd: 0, settledAt: '2026-12-14T13:00:00.000Z' });
    expect(await view.listReservations(T0 + 25 * HOUR + 1, async () => ALIVE)).toHaveLength(1);
  });

  it('calls an agent whose probe fails unknown', async () => {
    const { view } = await running();
    const rows = await view.listReservations(T0, async () => { throw new Error('backend is down'); });
    expect(rows.map((row) => row.agentState)).toEqual(['unknown', 'unknown']);
  });
});

describe('openReservationOf', () => {
  it('answers the amounts, and the checkpoint request once it was made', async () => {
    const { view } = await running();
    expect(view.openReservationOf(W1)).toEqual({ reservedUsd: 5, recordedUsd: 1.2, checkpointRequestedAt: null });
    expect(view.openReservationOf('agent-demo-1-worker-9')).toBeNull();

    const { requestBudgetCheckpoints } = await import('../budget-checkpoint.js');
    await requestBudgetCheckpoints(T0 + HOUR, { probe: async () => ALIVE, deliver: async (id) => (id === W1 ? null : 'pane is gone') });
    expect(view.openReservationOf(W1)).toMatchObject({ checkpointRequestedAt: '2026-12-14T13:00:00.000Z' });
    expect(view.openReservationOf(W2)).toMatchObject({ checkpointRequestedAt: null });
  });

  it('answers nothing when the ledger cannot be read', async () => {
    const { budget, view } = await running();
    budget.infra.getOverdeckDatabase().exec('DROP TABLE budget_launches');
    expect(view.openReservationOf(W1)).toBeNull();
  });
});

it('shows nothing and leaves the ledger alone with enforcement off', async () => {
  const { budget, view } = await running(false);
  expect(await view.listReservations(T0, async () => ALIVE)).toEqual([]);
  expect(view.openReservationOf(W1)).toBeNull();
  const tables = budget.infra.getOverdeckDatabase().prepare("SELECT name FROM sqlite_master WHERE name LIKE 'budget_%'").all();
  expect(tables).toEqual([]);
});
