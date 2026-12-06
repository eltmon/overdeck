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
import { withUatGenerationPromoting } from '../../../../lib/cloister/uat-promote-inflight.js';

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

/** PAN-5995: fe landed and was stamped; api did not. */
function partialRow(): UatGeneration {
  return {
    ...gen('ready'),
    repos: [
      { repoKey: 'fe', repoPath: '/repos/myn/fe', branch: 'uat/min-dune-1128-3', baseSha: 'a', targetBranch: 'main', worktreePath: '/repos/myn/workspaces/uat-min-dune-1128-3/fe', mergeOrder: 0, promotedAt: '2026-11-28T01:00:00.000Z', mergeSha: 'm1' },
      { repoKey: 'api', repoPath: '/repos/myn/api', branch: 'uat/min-dune-1128-3', baseSha: 'b', targetBranch: 'main', worktreePath: '/repos/myn/workspaces/uat-min-dune-1128-3/api', mergeOrder: 1, promotedAt: null, mergeSha: null },
    ],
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

  it('is idempotent: voiding an already-invalidated generation succeeds and writes nothing', async () => {
    const row = { ...gen('invalidated'), statusReason: 'voided by the operator: gone' };
    const { deps, updates, journal, teardowns } = makeDeps(row);

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'again', deps);

    expect(result).toEqual({
      status: 200,
      body: { voided: 'uat/min-dune-1128-3', statusReason: 'voided by the operator: gone', stackTeardown: 'skipped', alreadyVoided: true },
    });
    expect(updates).toEqual([]);
    expect(journal).toEqual([]);
    expect(teardowns).toEqual([]);
  });

  it('writes the journal entry before the stack teardown', async () => {
    const order: string[] = [];
    const { deps } = makeDeps(gen('ready'), {
      journal: async () => { order.push('journal'); },
      teardownStack: async () => { order.push('teardown'); },
    });

    await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(order).toEqual(['journal', 'teardown']);
  });

  it('refuses a generation a promote is merging, so promote\'s final write never overwrites a void', async () => {
    const { deps, updates } = makeDeps(gen('ready'));

    const result = await withUatGenerationPromoting('uat/min-dune-1128-3', () => voidUatGeneration('uat/min-dune-1128-3', 'x', deps));

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: expect.stringContaining('being merged to main') });
    expect(updates).toEqual([]);
  });

  it.each(['promoted', 'failed'] as const)('refuses an already-terminal %s generation', async (status) => {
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

  it('PAN-5995: refuses a partially promoted generation with no in-process promote mark (a restart mid-promote)', async () => {
    const row: UatGeneration = {
      ...gen('ready'),
      repos: [
        { repoKey: 'fe', repoPath: '/repos/myn/fe', branch: 'uat/min-dune-1128-3', baseSha: 'a', targetBranch: 'main', worktreePath: '/repos/myn/workspaces/uat-min-dune-1128-3/fe', mergeOrder: 0, promotedAt: '2026-11-28T01:00:00.000Z', mergeSha: 'm1' },
        { repoKey: 'api', repoPath: '/repos/myn/api', branch: 'uat/min-dune-1128-3', baseSha: 'b', targetBranch: 'main', worktreePath: '/repos/myn/workspaces/uat-min-dune-1128-3/api', mergeOrder: 1, promotedAt: null, mergeSha: null },
      ],
    };
    const { deps, updates, teardowns, journal } = makeDeps(row);

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(result.status).toBe(409);
    expect((result.body as { error: string }).error).toContain('partially promoted: resume promote');
    // It names the operator's way out.
    expect((result.body as { error: string }).error).toContain('pan merge void uat/min-dune-1128-3 --abandon-partial --reason <text>');
    expect(updates).toEqual([]);
    expect(teardowns).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('PAN-5995: --abandon-partial journals first, and changes nothing when the journal cannot be written', async () => {
    const { deps, updates, teardowns } = makeDeps(partialRow(), { journal: async () => { throw new Error('event store down'); } });

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'api MR closed', deps, { abandonPartial: true });

    expect(result.status).toBe(503);
    expect((result.body as { error: string }).error).toContain('was not abandoned');
    expect(updates).toEqual([]);
    expect(teardowns).toEqual([]);
  });

  it('PAN-5995: --abandon-partial needs a reason', async () => {
    const { deps, updates } = makeDeps(partialRow());

    const result = await voidUatGeneration('uat/min-dune-1128-3', '  ', deps, { abandonPartial: true });

    expect(result.status).toBe(400);
    expect(updates).toEqual([]);
  });

  it('PAN-5995: --abandon-partial invalidates the batch, names what landed, journals it, and never touches the landed repos', async () => {
    const { deps, updates, teardowns, journal } = makeDeps(partialRow());

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'the api MR was closed by hand', deps, { abandonPartial: true });

    const statusReason = 'abandoned by the operator while partially promoted (landed: fe@m1; not landed: api): the api MR was closed by hand';
    expect(result).toEqual({ status: 200, body: { voided: 'uat/min-dune-1128-3', statusReason, stackTeardown: 'done', abandoned: true } });
    // Status and reason only: the repo rows, with fe's promoted_at and merge sha, are not rewritten.
    expect(updates).toEqual([['uat/min-dune-1128-3', { status: 'invalidated', statusReason }]]);
    expect(teardowns).toEqual(['uat/min-dune-1128-3']);
    expect(journal[0]!.message).toBe('Operator abandoned partially promoted UAT batch uat/min-dune-1128-3');
    expect(journal[0]!.details).toContain('The landed repos keep their merges; nothing is reverted.');
  });

  it('keeps the void when the journal write fails', async () => {
    const { deps, updates } = makeDeps(gen('ready'), { journal: async () => { throw new Error('event store down'); } });

    const result = await voidUatGeneration('uat/min-dune-1128-3', 'x', deps);

    expect(result.status).toBe(200);
    expect(updates).toHaveLength(1);
  });
});
