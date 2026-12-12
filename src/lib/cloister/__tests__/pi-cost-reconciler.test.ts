import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Effect, Layer } from 'effect';

const mocks = vi.hoisted(() => ({
  reconcile: vi.fn(),
  getAgentState: vi.fn(),
}));

vi.mock('../../agents.js', () => ({
  getAgentState: mocks.getAgentState,
}));

vi.mock('../../overdeck/cost.js', () => ({
  CostDoorLive: Layer.empty,
  CostWriter: {
    use: vi.fn((fn: (writer: { reconcile: typeof mocks.reconcile }) => Effect.Effect<unknown>) =>
      fn({ reconcile: mocks.reconcile }),
    ),
  },
}));

import { _resetCostTickScopeForTests, reconcilePiCostEventsForRunningAgents } from '../pi-cost-reconciler.js';

describe('reconcilePiCostEventsForRunningAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetCostTickScopeForTests();
    mocks.reconcile.mockReturnValue(Effect.succeed({ imported: 0 }));
  });

  it('reconciles codex costs when a running agent has harness codex', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'codex' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).toHaveBeenCalledWith({ source: 'codex' });
  });

  it('reconciles ohmypi costs when a running agent has harness ohmypi', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'ohmypi' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).toHaveBeenCalledWith({ source: 'ohmypi' });
  });

  it('reconciles antigravity costs when a running agent has harness antigravity (PAN-5587)', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'antigravity' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).toHaveBeenCalledWith({ source: 'antigravity' });
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  });

  it('reconciles grok costs when a running agent has harness grok (PAN-5078)', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'grok' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).toHaveBeenCalledWith({ source: 'grok' });
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  });

  it('reconciles prime-agent costs when a running agent has harness prime-agent (PAN-3668)', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'prime-agent' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).toHaveBeenCalledWith({ source: 'prime-agent' });
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  });

  it('skips reconcile when no running agent uses ohmypi or codex', async () => {
    mocks.getAgentState.mockReturnValue({ harness: 'claude-code' });

    await reconcilePiCostEventsForRunningAgents([
      { id: 'agent-pan-1', tmuxActive: true } as never,
    ]);

    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
});

describe('cost reconcile tick scoping (PAN-6442)', () => {
  const tick = (ids: string[]) => reconcilePiCostEventsForRunningAgents(
    ids.map((id) => ({ id, tmuxActive: true }) as never),
  );
  const calls = () => mocks.reconcile.mock.calls.map(([opts]) => opts as { source: string; agentIds?: string[] });

  beforeEach(() => {
    vi.clearAllMocks();
    _resetCostTickScopeForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.getAgentState.mockReturnValue({ harness: 'ohmypi' });
    mocks.reconcile.mockReturnValue(Effect.succeed({ imported: 0 }));
  });

  it('the first tick reconciles unscoped', async () => {
    await tick(['agent-a']);

    expect(calls()).toEqual([{ source: 'ohmypi' }]);
  });

  it('an empty first tick followed by a running agent reconciles unscoped', async () => {
    await tick([]);
    await tick(['agent-a']);

    expect(calls()).toEqual([{ source: 'ohmypi' }]);
  });

  it('a failed unscoped sweep is retried unscoped next tick', async () => {
    mocks.reconcile.mockReturnValueOnce(Effect.fail(new Error('boom')));

    await tick(['agent-a']);
    await tick(['agent-a']);

    expect(calls()).toEqual([{ source: 'ohmypi' }, { source: 'ohmypi' }]);
  });

  it('a later tick passes the running agent ids', async () => {
    await tick(['agent-a']);
    await tick(['agent-a']);

    expect(calls()[1]).toEqual({ source: 'ohmypi', agentIds: ['agent-a'] });
  });

  it('an agent that stopped is included for exactly one more tick', async () => {
    await tick(['agent-a']);
    await tick(['agent-a']);
    await tick([]);
    await tick([]);

    expect(calls()).toEqual([
      { source: 'ohmypi' },
      { source: 'ohmypi', agentIds: ['agent-a'] },
      { source: 'ohmypi', agentIds: ['agent-a'] },
    ]);
  });

  it('a failed trailing tick retries the stopped agent on the next tick', async () => {
    await tick(['agent-a']);
    await tick(['agent-a']);
    mocks.reconcile.mockReturnValueOnce(Effect.fail(new Error('boom')));
    await tick([]);
    await tick([]);
    await tick([]);

    expect(calls()).toEqual([
      { source: 'ohmypi' },
      { source: 'ohmypi', agentIds: ['agent-a'] },
      { source: 'ohmypi', agentIds: ['agent-a'] },
      { source: 'ohmypi', agentIds: ['agent-a'] },
    ]);
  });

  it('no running and no previous ids skips the source', async () => {
    await tick(['agent-a']);
    await tick([]);
    mocks.reconcile.mockClear();

    await tick([]);

    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
});
