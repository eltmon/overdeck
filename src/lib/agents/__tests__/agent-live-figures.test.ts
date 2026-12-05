import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import * as costAgentStats from '../../overdeck/cost-agent-stats.js';
import * as runtimeState from '../runtime-state.js';

vi.mock('../../overdeck/cost-agent-stats.js', async (importOriginal) => {
  const original = await importOriginal<typeof costAgentStats>();
  return { ...original, getAgentRunCosts: vi.fn() };
});

vi.mock('../runtime-state.js', async (importOriginal) => {
  const original = await importOriginal<typeof runtimeState>();
  return { ...original, getAgentRuntimeState: vi.fn() };
});

import {
  applyAgentLiveFigures,
  readAgentLiveFigures,
  readAgentRunCosts,
  resolveAgentLiveFigures,
} from '../agent-live-figures.js';

const getAgentRunCostsMock = vi.mocked(costAgentStats.getAgentRunCosts);
const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState);

describe('resolveAgentLiveFigures', () => {
  it('uses the ledger run cost for a claude-code agent whose stored costSoFar is the legacy placeholder', () => {
    const figures = resolveAgentLiveFigures(
      { harness: 'claude-code', costSoFar: 0, lastActivity: undefined },
      { runCost: { costUsd: 1.25, lastEventAt: '2026-12-05T06:00:00.000Z' } },
    );
    expect(figures.costSoFar).toBe(1.25);
  });

  it('omits costSoFar for a claude-code agent with a stored value but no run cost', () => {
    const figures = resolveAgentLiveFigures(
      { harness: 'claude-code', costSoFar: 3, lastActivity: undefined },
      { runCost: null },
    );
    expect('costSoFar' in figures).toBe(false);
  });

  it('for codex, takes the max of the stored costSoFar and the run cost', () => {
    const higherStored = resolveAgentLiveFigures(
      { harness: 'codex', costSoFar: 2, lastActivity: undefined },
      { runCost: { costUsd: 1.5, lastEventAt: '2026-12-05T06:00:00.000Z' } },
    );
    expect(higherStored.costSoFar).toBe(2);

    const higherLedger = resolveAgentLiveFigures(
      { harness: 'codex', costSoFar: 1, lastActivity: undefined },
      { runCost: { costUsd: 1.5, lastEventAt: '2026-12-05T06:00:00.000Z' } },
    );
    expect(higherLedger.costSoFar).toBe(1.5);
  });

  it('lastActivity is the max of stored, runtime and ledger timestamps', () => {
    const figures = resolveAgentLiveFigures(
      { harness: 'claude-code', costSoFar: undefined, lastActivity: '2026-12-05T04:17:37.704Z' },
      { runtimeLastActivity: '2026-12-05T06:00:00.000Z', runCost: { costUsd: 1, lastEventAt: '2026-12-05T06:30:00.000Z' } },
    );
    expect(figures.lastActivity).toBe('2026-12-05T06:30:00.000Z');
  });

  it('skips unparseable activity timestamps', () => {
    const figures = resolveAgentLiveFigures(
      { harness: 'claude-code', costSoFar: undefined, lastActivity: 'not-a-date' },
      { runtimeLastActivity: '2026-12-05T06:00:00.000Z' },
    );
    expect(figures.lastActivity).toBe('2026-12-05T06:00:00.000Z');
  });

  it('omits lastActivity when every candidate is missing or unparseable', () => {
    const figures = resolveAgentLiveFigures(
      { harness: 'claude-code', costSoFar: undefined, lastActivity: 'not-a-date' },
      {},
    );
    expect('lastActivity' in figures).toBe(false);
  });
});

describe('readAgentRunCosts', () => {
  beforeEach(() => {
    getAgentRunCostsMock.mockReset();
  });

  it('returns an empty map and warns once per process when the ledger read throws', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getAgentRunCostsMock.mockImplementation(() => {
      throw new Error('db unavailable');
    });

    const first = readAgentRunCosts([{ id: 'agent-a', startedAt: '2026-12-05T00:00:00.000Z' }]);
    const second = readAgentRunCosts([{ id: 'agent-b', startedAt: '2026-12-05T00:00:00.000Z' }]);

    expect(first.size).toBe(0);
    expect(second.size).toBe(0);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});

describe('applyAgentLiveFigures', () => {
  it('drops the stored costSoFar/lastActivity and applies only resolved figures', () => {
    const result = applyAgentLiveFigures({ id: 'a', costSoFar: 0, lastActivity: 'x' }, {});
    expect(result).toEqual({ id: 'a' });
  });
});

describe('readAgentLiveFigures', () => {
  beforeEach(() => {
    getAgentRunCostsMock.mockReset();
    getAgentRuntimeStateMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls the runtime reader only for agents selected by includeRuntime', async () => {
    getAgentRunCostsMock.mockReturnValue(new Map());
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', lastActivity: '2026-12-05T06:00:00.000Z' }));

    const a = { id: 'a', startedAt: '2026-12-05T00:00:00.000Z', harness: 'claude-code' as const, costSoFar: undefined, lastActivity: undefined };
    const b = { id: 'b', startedAt: '2026-12-05T00:00:00.000Z', harness: 'claude-code' as const, costSoFar: undefined, lastActivity: undefined };

    await readAgentLiveFigures([a, b], { includeRuntime: (s) => s.id === 'a' });

    expect(getAgentRuntimeStateMock).toHaveBeenCalledTimes(1);
    expect(getAgentRuntimeStateMock).toHaveBeenCalledWith('a');
  });
});
