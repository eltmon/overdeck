/**
 * PAN-6320: the start gate's 409 (`canStartFresh` false) carries the work
 * agent's lifecycle snapshot. The finalize auto-handoff and deacon-lite's
 * retry read it the same way:
 * - record says starting or running → `already-running`: someone started the
 *   agent first, so nothing is retried and nothing failed;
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

  it('keeps retrying a live pane with no running record', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => startGateRefusal({ agentStatus: 'unknown', hasLivePane: true })));

    const retry = await spawnWorkAgentThroughAgentsEndpoint('PAN-1', 'http://127.0.0.1:3011');

    expect(retry.skippedReason).toBe('guardrails');
  });
});
