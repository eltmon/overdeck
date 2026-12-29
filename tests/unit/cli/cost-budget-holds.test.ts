/** PAN-6517: `pan cost holds` and `pan cost resume`. The dashboard is a mocked callDashboard. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BudgetReservationRow } from '@overdeck/contracts';

import { formatBudgetHolds, OPERATOR_ONLY_RESUME, runCostHolds, runCostReservations, runCostResume, type BudgetHoldWire } from '../../../src/cli/commands/cost.js';

const HOLD: BudgetHoldWire = {
  id: 'h1', issueId: 'DEMO-1', projectKey: 'demo', scope: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted',
  detail: { metric: 'usd', settled: 8, inFlight: 2, limit: 10, estimate: 2 }, createdAt: '2026-12-14T12:00:00.000Z',
};

function answer(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

const savedAgent = process.env.OVERDECK_AGENT_ID;

beforeEach(() => {
  delete process.env.OVERDECK_AGENT_ID;
});

afterEach(() => {
  if (savedAgent === undefined) delete process.env.OVERDECK_AGENT_ID;
  else process.env.OVERDECK_AGENT_ID = savedAgent;
  vi.restoreAllMocks();
});

describe('pan cost resume', () => {
  it('refuses inside an agent session without calling the dashboard', async () => {
    process.env.OVERDECK_AGENT_ID = 'agent-demo-1';
    const call = answer(200, {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runCostResume('h1', { addUsd: '5', reason: 'x' }, { callDashboard: call })).toBe(1);
    expect(errors).toHaveBeenCalledWith(OPERATOR_ONLY_RESUME);
    expect(call).not.toHaveBeenCalled();
  });

  it('posts the D-13 body to the resume route', async () => {
    const call = answer(200, { resolved: ['h1'], grants: [] });
    const lines: string[] = [];
    expect(await runCostResume('h1', { addUsd: '5', reason: 'more budget' }, { callDashboard: call, log: (line) => lines.push(line) })).toBe(0);
    expect(call).toHaveBeenCalledWith('/api/budgets/holds/h1/resume', { method: 'POST', body: { add: { usd: 5 }, reason: 'more budget' } });
    expect(lines).toEqual(['Resumed 1 hold(s). Start the issue again to continue.']);
  });

  it('says what follows for a refused review (PAN-7866)', async () => {
    const lines: string[] = [];
    await runCostResume('h1', { addUsd: '6', reason: 'x' }, { callDashboard: answer(200, { resolved: ['h1'], next: 'Overdeck starts the review again by itself.' }), log: (line) => lines.push(line) });
    expect(lines).toEqual(['Resumed 1 hold(s). Overdeck starts the review again by itself.']);
  });

  it('sends allowUnpriced and reports a refused resume with exit code 1', async () => {
    const call = answer(400, { error: 'A pricing-unknown hold needs allowUnpriced to resume', code: 'add-required' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runCostResume('h2', { allowUnpriced: true, reason: 'ok' }, { callDashboard: call })).toBe(1);
    expect(call).toHaveBeenCalledWith('/api/budgets/holds/h2/resume', { method: 'POST', body: { reason: 'ok', allowUnpriced: true } });
  });
});

describe('pan cost holds', () => {
  it('prints the holds as JSON', async () => {
    const lines: string[] = [];
    await runCostHolds({ json: true }, { callDashboard: answer(200, { holds: [HOLD] }), log: (line) => lines.push(line) });
    expect(JSON.parse(lines.join('\n'))).toEqual([HOLD]);
  });

  it('prints settled and in-flight spend in separate columns', () => {
    const [line] = formatBudgetHolds([HOLD]);
    expect(line).toContain('h1  DEMO-1  book  spent $8.00 plus $2.00 in flight of $10.00');
    expect(line).toMatch(/settled \S+8\.00 {2}in flight \S+2\.00$/);
    expect(formatBudgetHolds([])).toEqual(['No budget holds.']);
  });
});

describe('pan cost reservations (PAN-7866)', () => {
  const OPEN: BudgetReservationRow = {
    id: 'l1', agentId: 'agent-demo-1-worker-1', issueId: 'DEMO-1', role: 'worker', estimateUsd: 5, recordedUsd: 1.2, heldUsd: 3.8,
    status: 'open', settleReason: null, agentState: 'running', checkpoint: 'requested', checkpointAt: '2026-12-14T13:00:00.000Z',
    deadlineAt: '2026-12-14T13:00:00.000Z', reservedAt: '2026-12-14T12:00:00.000Z', settledAt: null,
  };
  const SETTLED: BudgetReservationRow = { ...OPEN, id: 'l2', agentId: 'agent-demo-1-review', role: 'review', status: 'settled', settleReason: 'reported', agentState: 'stopped', checkpoint: 'not-due' };

  async function print(body: unknown, json = false): Promise<string[]> {
    const lines: string[] = [];
    const call = answer(200, body);
    await runCostReservations({ json }, { callDashboard: call, log: (line) => lines.push(line) });
    expect(call).toHaveBeenCalledWith('/api/budgets/holds?reservations=1', { method: 'GET' });
    return lines;
  }

  it('prints reserved and recorded amounts in their own columns, with the state, the reason and the checkpoint', async () => {
    expect(await print({ holds: [], reservations: [OPEN, SETTLED] })).toEqual([
      'agent-demo-1-worker-1  DEMO-1  worker  reserved $5.00  recorded $1.20  open  agent running  checkpoint requested',
      'agent-demo-1-review  DEMO-1  review  reserved $5.00  recorded $1.20  settled (reported)  agent stopped',
    ]);
  });

  it('prints JSON, and says when there are none', async () => {
    expect(JSON.parse((await print({ reservations: [OPEN] }, true)).join('\n'))).toEqual([OPEN]);
    expect(await print({ holds: [] })).toEqual(['No budget reservations.']);
  });

  it('fails for a credential that may not read them', async () => {
    await expect(runCostReservations({}, { callDashboard: answer(403, { error: 'Budget holds can only be resumed by the operator' }) })).rejects.toThrow('operator');
  });
});
