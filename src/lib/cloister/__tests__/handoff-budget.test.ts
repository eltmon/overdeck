/** PAN-6517: a model handoff checks the work budget before it stops the running agent. */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  spawnAgent: vi.fn(),
  stopAgent: vi.fn(),
  preflightWorkLaunch: vi.fn(),
}));

vi.mock('../../agents.js', () => ({
  getAgentState: mocks.getAgentState,
  saveAgentStateSync: vi.fn(),
  spawnAgent: mocks.spawnAgent,
  spawnRun: vi.fn(),
  stopAgent: mocks.stopAgent,
  getAgentDir: vi.fn((id: string) => `/nonexistent/${id}`),
}));

vi.mock('../handoff-context.js', () => ({
  captureHandoffContext: vi.fn(async () => ({})),
  buildHandoffPrompt: vi.fn(() => 'handoff prompt'),
}));

vi.mock('../factory-limits-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../factory-limits-gate.js')>();
  return { ...actual, preflightWorkLaunch: mocks.preflightWorkLaunch };
});

import { BudgetPausedError } from '../factory-limits-gate.js';
import { performHandoff } from '../handoff.js';

const workAgent = { id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/nonexistent/ws', harness: 'claude-code', role: 'work', model: 'claude-sonnet-5' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stopAgent.mockReturnValue(Effect.succeed(undefined));
});

describe('performHandoff budget preflight', () => {
  it('returns the refusal without stopping or respawning the agent', async () => {
    mocks.getAgentState.mockReturnValue(workAgent);
    const refusal = new BudgetPausedError('PAN-1', [{ holdId: 'h1', kind: 'run', scopeKey: 'run:PAN-1', reason: 'time-exhausted', detail: { used: 30, limit: 30 } }], ['time-exhausted']);
    mocks.preflightWorkLaunch.mockImplementation(() => { throw refusal; });

    const result = await performHandoff('agent-pan-1', { targetModel: 'claude-opus-5-5', reason: 'escalate', waitForIdle: false });

    expect(result).toEqual({ success: false, method: 'kill-spawn', error: refusal.message });
    expect(mocks.preflightWorkLaunch).toHaveBeenCalledWith({ issueId: 'PAN-1', workspace: '/nonexistent/ws', agentId: 'agent-pan-1' });
    expect(mocks.stopAgent).not.toHaveBeenCalled();
    expect(mocks.spawnAgent).not.toHaveBeenCalled();
  });

  it('never checks a review agent', async () => {
    mocks.getAgentState.mockReturnValue({ ...workAgent, id: 'agent-pan-1-review', role: 'review' });
    mocks.spawnAgent.mockResolvedValue({ id: 'agent-pan-1-review' });
    await performHandoff('agent-pan-1-review', { targetModel: 'claude-opus-5-5', reason: 'escalate', waitForIdle: false });
    expect(mocks.preflightWorkLaunch).not.toHaveBeenCalled();
  });
});
