/**
 * PAN-5966: the operator's void verb for a UAT generation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UatGeneration } from '../../../../lib/overdeck/merge-types.js';
import {
  VOID_TEARDOWN_DEADLINE_MS,
  voidUatGeneration,
  type VoidUatGenerationDeps,
} from '../uat-generation-void.js';

function gen(status: UatGeneration['status']): UatGeneration {
  return {
    name: 'uat/min-dune-1128-3',
    worktreePath: '/repos/myn/workspaces/uat-min-dune-1128-3',
    projectRoot: '/repos/myn',
    baseSha: 'fe@aaa1111',
    status,
    members: [
      { issueId: 'MIN-1142', title: 'One', branch: 'feature/min-1142', headSha: 'h1', mergeOrder: 1 },
      { issueId: 'MIN-1147', title: 'Two', branch: 'feature/min-1147', headSha: 'h2', mergeOrder: 2 },
    ],
    heldOut: [],
    resolutions: [],
    stackStartedAt: '2026-11-28T00:00:00.000Z',
    cleanedAt: null,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };
}

function makeDeps(row: UatGeneration | null, overrides: Partial<VoidUatGenerationDeps> = {}) {
  const updates: Array<[string, unknown]> = [];
  const journal: Array<{ message: string; details: string }> = [];
  const teardowns: string[] = [];
  const deps: VoidUatGenerationDeps = {
    get: () => row,
    update: (name, patch) => { updates.push([name, patch]); },
    teardownStack: async (g) => { teardowns.push(g.name); },
    journal: async (entry) => { journal.push(entry); },
    log: () => {},
    ...overrides,
  };
  return { deps, updates, journal, teardowns };
}

describe('voidUatGeneration', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('voids a ready generation: invalidated with the reason, stack torn down, journaled', async () => {
    const { deps, updates, journal, teardowns } = makeDeps(gen('ready'));

    const result = await voidUatGeneration('uat/min-dune-1128-3', '  both members merged by hand ', deps);

    expect(result).toEqual({
      status: 200,
      body: { voided: 'uat/min-dune-1128-3', statusReason: 'voided by the operator: both members merged by hand', stackTeardown: 'done' },
    });
    expect(updates).toEqual([['uat/min-dune-1128-3', { status: 'invalidated', statusReason: 'voided by the operator: both members merged by hand' }]]);
    expect(teardowns).toEqual(['uat/min-dune-1128-3']);
    expect(journal).toHaveLength(1);
    expect(journal[0]!.message).toBe('Operator voided UAT batch uat/min-dune-1128-3');
    expect(journal[0]!.details).toContain('MIN-1142, MIN-1147');
    expect(journal[0]!.details).toContain('Was ready');
  });

  it('voids a superseded generation and words a missing reason plainly', async () => {
    const { deps, updates } = makeDeps(gen('superseded'));

    const result = await voidUatGeneration('uat/min-dune-1128-3', '', deps);

    expect(result.status).toBe(200);
    expect(updates[0]![1]).toEqual({ status: 'invalidated', statusReason: 'voided by the operator' });
  });

  it('404s an unknown generation and writes nothing', async () => {
    const { deps, updates, journal } = makeDeps(null);

    const result = await voidUatGeneration('uat/ghost-0101', 'x', deps);

    expect(result.status).toBe(404);
    expect(updates).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('refuses an assembling generation, whose engine write would overwrite the void', async () => {
    const { deps, updates } = makeDeps(gen('assembling'));

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: expect.stringContaining('still assembling') });
    expect(updates).toEqual([]);
  });

  it.each(['invalidated', 'promoted', 'failed'] as const)('refuses an already-terminal %s generation', async (status) => {
    const { deps, updates, teardowns } = makeDeps(gen(status));

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(result.status).toBe(409);
    expect(updates).toEqual([]);
    expect(teardowns).toEqual([]);
  });

  it('answers once the teardown deadline passes, reporting the teardown as failed', async () => {
    const { deps, updates, journal } = makeDeps(gen('ready'), { teardownStack: () => new Promise(() => {}) });

    const pending = voidUatGeneration('uat/min-dune-1128-3', 'x', deps);
    await vi.advanceTimersByTimeAsync(VOID_TEARDOWN_DEADLINE_MS);
    const result = await pending;

    expect(result.body).toMatchObject({ stackTeardown: 'failed' });
    expect(updates).toHaveLength(1);
    expect(journal).toHaveLength(1);
  });

  it('keeps the void when the journal write fails', async () => {
    const { deps, updates } = makeDeps(gen('ready'), { journal: async () => { throw new Error('event store down'); } });

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(result.status).toBe(200);
    expect(updates).toHaveLength(1);
  });
});
