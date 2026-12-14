/**
 * PAN-6517: every work-agent launch site checks the hard budget before it
 * writes a launcher, a pane or agent state, and a refusal never stops a
 * running agent. The budget gate itself is mocked here; its behaviour is
 * tested in cloister/__tests__/factory-limits-gate.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BudgetPausedError } from '../../cloister/factory-limits-gate.js';

const mocks = vi.hoisted(() => ({
  admitWorkLaunch: vi.fn(),
  launchAgentPane: vi.fn(),
  agentPaneExists: vi.fn(async () => false),
  stopAfterGate: vi.fn(() => { throw new Error('stopped after the budget gate'); }),
}));

vi.mock('../../cloister/factory-limits-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cloister/factory-limits-gate.js')>();
  return { ...actual, admitWorkLaunch: mocks.admitWorkLaunch };
});

vi.mock('../../terminal-backends/launch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/launch.js')>();
  return { ...actual, agentPaneExists: mocks.agentPaneExists, launchAgentPane: mocks.launchAgentPane };
});

vi.mock('../start-claim.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../start-claim.js')>();
  return { ...actual, claimAgentStart: vi.fn(async () => ({ release: async () => undefined })) };
});

vi.mock('../spawn-prep.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spawn-prep.js')>();
  return {
    ...actual,
    prepareWorkspaceForAgentSpawn: vi.fn(async () => undefined),
    resolveSingleWorkTierSpawnParams: vi.fn(() => ({})),
    // The first call after the budget gate: reaching it proves the gate let the launch through.
    logTierFitnessAtSpawn: mocks.stopAfterGate,
  };
});

vi.mock('../../hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks.js')>();
  return { ...actual, initHook: vi.fn() };
});

vi.mock('../workflow-start-gate.js', () => ({ assertWorkStartAllowed: vi.fn() }));
vi.mock('../cpu-dispatch-hold.js', () => ({ assertSpawnAdmittedForCpu: vi.fn(async () => undefined) }));

vi.mock('../provider-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-env.js')>();
  return { ...actual, determineModel: vi.fn(() => 'claude-opus-5-5') };
});

import { spawnAgent } from '../spawn.js';

function paused(): BudgetPausedError {
  return new BudgetPausedError('PAN-1', [{
    holdId: 'h1', kind: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted', detail: { settled: 8, inFlight: 2, limit: 10 },
  }], ['spend-exhausted']);
}

const base = { issueId: 'PAN-1', workspace: '/nonexistent/workspaces/feature-pan-1', prompt: 'go', startedBy: 'operator:cli:pan-start' } as const;

beforeEach(() => {
  mocks.admitWorkLaunch.mockReset();
  mocks.launchAgentPane.mockReset();
  mocks.stopAfterGate.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('spawnClaimedAgent', () => {
  it('rejects a refused work launch before any pane is launched', async () => {
    mocks.admitWorkLaunch.mockImplementation(() => { throw paused(); });
    await expect(spawnAgent({ ...base })).rejects.toBeInstanceOf(BudgetPausedError);
    expect(mocks.admitWorkLaunch).toHaveBeenCalledWith({ issueId: 'PAN-1', agentId: 'agent-pan-1', workspace: base.workspace, model: 'claude-opus-5-5' });
    expect(mocks.stopAfterGate).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('passes an admitted work launch on to the rest of the spawn', async () => {
    mocks.admitWorkLaunch.mockReturnValue({ status: 'reserved', attemptId: 'run:PAN-1#1' });
    await expect(spawnAgent({ ...base })).rejects.toThrow('stopped after the budget gate');
    expect(mocks.admitWorkLaunch).toHaveBeenCalledTimes(1);
  });

  it('never checks a slot spawn or a strike agent', async () => {
    await expect(spawnAgent({ ...base, slotItemId: 'item-1', agentId: 'agent-pan-1-item-1' })).rejects.toThrow('stopped after the budget gate');
    await expect(spawnAgent({ ...base, role: 'strike' })).rejects.toThrow('stopped after the budget gate');
    expect(mocks.admitWorkLaunch).not.toHaveBeenCalled();
  });
});
