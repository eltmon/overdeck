/**
 * PAN-6320: the start gate's 409 (`canStartFresh` false) carries the work
 * agent's lifecycle snapshot. The finalize auto-handoff and deacon-lite's
 * retry read it the same way:
 * - record says starting or running and the pane is live → `already-running`:
 *   someone started the agent first, so nothing is retried and nothing failed;
 * - record says running but the pane is dead (a crash) → a visible failure,
 *   never a stand-down;
 * - a live pane with no running record → deferred, retried by deacon-lite;
 * - anything else (a saved resumable session) → a plain failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/internal-token.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/lib/internal-token.js')>(),
  getInternalToken: vi.fn(() => 'test-internal-token'),
}));

import { completePlanningAutoSpawn } from '../../../src/lib/overdeck/planning-promotion.js';
import { classifyStartGateRefusal, spawnWorkAgentThroughAgentsEndpoint } from '../../../src/lib/cloister/work-agent-start.js';

const startGateRefusal = (lifecycle: { agentStatus: string; hasLivePane: boolean }) => new Response(JSON.stringify({
  error: `Agent agent-pan-1 cannot start fresh (status ${lifecycle.agentStatus}).`,
  lifecycle: { agentId: 'agent-pan-1', canStartFresh: false, ...lifecycle },
}), { status: 409 });

const finalizeHandoff = (response: () => Response) => completePlanningAutoSpawn({
  issueId: 'PAN-1',
  autoSpawn: true,
  dashboardOrigin: 'http://127.0.0.1:3011',
  readAgentState: () => null,
  fetchImpl: async () => response(),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classifyStartGateRefusal', () => {
  it('reads the lifecycle snapshot only on a 409 that carries one', () => {
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'running', hasLivePane: true } })).toBe('already-running');
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'starting', hasLivePane: true } })).toBe('already-running');
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'unknown', hasLivePane: true } })).toBe('live-pane');
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'stopped', hasLivePane: false } })).toBe('blocked');
    // A crash: the record says running, the pane is dead, a saved session blocks the fresh start.
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'running', hasLivePane: false } })).toBe('blocked');
    expect(classifyStartGateRefusal(409, { lifecycle: { agentStatus: 'starting', hasLivePane: false } })).toBe('blocked');
    expect(classifyStartGateRefusal(409, { code: 'AGENT_START_IN_FLIGHT' })).toBeNull();
    expect(classifyStartGateRefusal(500, { lifecycle: { agentStatus: 'running' } })).toBeNull();
  });
});

describe('finalize auto-handoff on a start-gate refusal (PAN-6320)', () => {
  it('reports already-running, not deferred, when the record says running', async () => {
    const handoff = await finalizeHandoff(() => startGateRefusal({ agentStatus: 'running', hasLivePane: true }));

    expect(handoff).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'already-running', workAgentHttpStatus: 409 });
    expect(handoff).not.toHaveProperty('workAgentDeferred');
  });

  it('defers a live-pane refusal with no running record for deacon-lite', async () => {
    const handoff = await finalizeHandoff(() => startGateRefusal({ agentStatus: 'unknown', hasLivePane: true }));

    expect(handoff).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'start-blocked', workAgentDeferred: true });
  });

  it('keeps a crashed agent (running record, dead pane) a visible failure, not a stand-down', async () => {
    const handoff = await finalizeHandoff(() => startGateRefusal({ agentStatus: 'running', hasLivePane: false }));

    expect(handoff).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'start-blocked' });
    expect(handoff).not.toHaveProperty('workAgentDeferred');
  });

  it('keeps a saved-session refusal a plain failure (waiting does not clear it)', async () => {
    const handoff = await finalizeHandoff(() => startGateRefusal({ agentStatus: 'stopped', hasLivePane: false }));

    expect(handoff).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'start-blocked' });
    expect(handoff).not.toHaveProperty('workAgentDeferred');
  });
});

describe('deacon-lite retry on a start-gate refusal (PAN-6320)', () => {
  it('classifies a running record as already-running, which deacon-lite stands down on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => startGateRefusal({ agentStatus: 'running', hasLivePane: true })));

    const retry = await spawnWorkAgentThroughAgentsEndpoint('PAN-1', 'http://127.0.0.1:3011');

    expect(retry.skippedReason).toBe('already-running');
  });

  it('does not stand down on a crashed agent (running record, dead pane)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => startGateRefusal({ agentStatus: 'running', hasLivePane: false })));

    const retry = await spawnWorkAgentThroughAgentsEndpoint('PAN-1', 'http://127.0.0.1:3011');

    expect(retry.skippedReason).not.toBe('already-running');
  });

  it('keeps retrying a live pane with no running record', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => startGateRefusal({ agentStatus: 'unknown', hasLivePane: true })));

    const retry = await spawnWorkAgentThroughAgentsEndpoint('PAN-1', 'http://127.0.0.1:3011');

    expect(retry.skippedReason).toBe('guardrails');
  });
});

describe('deacon-lite retry on a budget refusal (PAN-6517)', () => {
  it('classifies a 409 budget-paused as budget-paused, which deacon-lite stands down on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      success: false, code: 'budget-paused', budgetPaused: true, holdIds: ['h1'], reasons: ['spend-exhausted'],
      error: 'PAN-1 is paused by its book budget (spent $8.00 plus $2.00 in flight of $10.00).',
    }), { status: 409 })));

    const retry = await spawnWorkAgentThroughAgentsEndpoint('PAN-1', 'http://127.0.0.1:3011');

    expect(retry.skippedReason).toBe('budget-paused');
  });
});
