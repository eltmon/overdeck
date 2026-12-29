/**
 * Tests for batch promotion (PAN-1737) — merge-what-you-tested semantics,
 * stale-base rejection, exactly-once post-merge fan-out. All deps faked.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  promoteUatGeneration,
  promoteStatusRefusal,
  buildPromoteMergeMessage,
  type UatPromoteDeps,
} from '../../../../src/lib/cloister/uat-promote.js';
import type { UatGeneration, UatGenerationStatus } from '../../../../src/lib/database/uat-generations-db.js';
import { isUatGenerationPromoting } from '../../../../src/lib/cloister/uat-promote-inflight.js';
import { usersHomeInUse } from '../../../helpers/users-home.js';

const MAIN = 'main-sha-1';
const PROJ = '/proj';

function gen(name: string, status: UatGenerationStatus = 'ready', overrides: Partial<UatGeneration> = {}): UatGeneration {
  return {
    name, worktreePath: `/proj/workspaces/${name.replace(/\//g, '-')}`, projectRoot: PROJ,
    baseSha: MAIN, status,
    members: [
      { issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 },
      { issueId: 'PAN-2', title: 'Second', branch: 'feature/pan-2', headSha: 'h2', mergeOrder: 2 },
    ],
    heldOut: [], resolutions: [], stackStartedAt: null,
    createdAt: '2026-06-10T00:00:00.000Z', updatedAt: '',
    ...overrides,
  };
}

function makeDeps(rows: UatGeneration[], options: { mainSha?: string; failMerge?: boolean; mainChangedFiles?: string[]; batchChangedFiles?: string[]; ineligible?: Record<string, string> } = {}): UatPromoteDeps & {
  map: Map<string, UatGeneration>;
  merges: Array<{ branch: string; message: string }>;
  teardowns: string[];
  fired: Array<{ issueId: string; options?: { sourceBranch?: string; verifiedMergedRef?: string } }>;
} {
  const map = new Map(rows.map((g) => [g.name, g]));
  const merges: Array<{ branch: string; message: string }> = [];
  const teardowns: string[] = [];
  const fired: Array<{ issueId: string; options?: { sourceBranch?: string; verifiedMergedRef?: string } }> = [];
  return {
    map, merges, teardowns, fired,
    git: {
      fetchMain: async () => options.mainSha ?? MAIN,
      mergeIntoMain: async (branch, message) => {
        if (options.failMerge) throw new Error('push rejected (non-fast-forward)');
        merges.push({ branch, message });
        return 'merge-sha-xyz';
      },
      changedFilesSince: async () => options.mainChangedFiles ?? [],
      batchChangedFiles: async () => options.batchChangedFiles ?? ['src/feature-a.ts', 'src/feature-b.ts'],
    },
    store: {
      get: (name) => map.get(name) ?? null,
      insert: () => { throw new Error('unused'); },
      update: (name, patch) => {
        const existing = map.get(name);
        if (!existing) throw new Error(`not found: ${name}`);
        map.set(name, { ...existing, ...patch } as UatGeneration);
      },
      listNames: () => [...map.keys()],
      listChain: (root, statuses) =>
        [...map.values()]
          .filter((g) => g.projectRoot === root)
          .filter((g) => !statuses || statuses.includes(g.status))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    },
    teardownStack: async (g) => { teardowns.push(g.name); },
    firePostMerge: (issueId, options) => { fired.push({ issueId, options }); return true; },
    memberEligibility: (issueId) => {
      const reason = options.ineligible?.[issueId];
      return reason ? { eligible: false, reason } : { eligible: true };
    },
    log: () => {},
  };
}

// promote-fast-refusal.ac1
describe('promoteStatusRefusal', () => {
  it('refuses with wrong-status for every non-promotable status', () => {
    // PAN-5966: superseded is not promotable — only the current batch merges.
    for (const status of ['superseded', 'invalidated', 'failed', 'assembling', 'promoted'] as const) {
      expect(promoteStatusRefusal('uat/pan-x-0610', gen('uat/pan-x-0610', status))).toMatchObject({
        success: false,
        reason: 'wrong-status',
        message: `uat/pan-x-0610 is ${status} — only the current ready batch can be merged to main`,
      });
    }
  });

  it('returns null only for a ready generation', () => {
    expect(promoteStatusRefusal('uat/pan-x-0610', gen('uat/pan-x-0610', 'ready'))).toBeNull();
  });

  it('refuses with not-found for an undefined generation', () => {
    expect(promoteStatusRefusal('uat/pan-ghost-0610', undefined)).toEqual({
      success: false,
      reason: 'not-found',
      message: 'No UAT generation named uat/pan-ghost-0610',
    });
    expect(promoteStatusRefusal('uat/pan-ghost-0610', null)).toMatchObject({ reason: 'not-found' });
  });

  it('refuses with not-found when the generation belongs to a different project root', () => {
    expect(promoteStatusRefusal('uat/pan-x-0610', gen('uat/pan-x-0610', 'ready'), '/other-proj')).toMatchObject({
      reason: 'not-found',
    });
  });
});

describe('promoteUatGeneration — success', () => {
  it('merges the batch, flips to promoted, tears down its stack, fires post-merge once per member', async () => {
    const deps = makeDeps([gen('uat/pan-otter-0610')]);

    const result = await promoteUatGeneration('uat/pan-otter-0610', PROJ, deps);

    expect(result).toMatchObject({
      success: true,
      mergeSha: 'merge-sha-xyz',
      members: ['PAN-1', 'PAN-2'],
      postMergeStarted: ['PAN-1', 'PAN-2'],
    });
    expect(deps.merges).toHaveLength(1);
    expect(deps.merges[0]!.branch).toBe('uat/pan-otter-0610');
    expect(deps.merges[0]!.message).toMatch(/^Merge UAT batch uat\/pan-otter-0610 \(PAN-1, PAN-2\)/);
    expect(deps.map.get('uat/pan-otter-0610')!.status).toBe('promoted');
    expect(deps.teardowns).toContain('uat/pan-otter-0610');
    expect(deps.fired).toEqual([
      { issueId: 'PAN-1', options: { sourceBranch: 'feature/pan-1', verifiedMergedRef: 'h1' } },
      { issueId: 'PAN-2', options: { sourceBranch: 'feature/pan-2', verifiedMergedRef: 'h2' } },
    ]);
  });

  it('PAN-5995: never voids a partially promoted sibling', async () => {
    const landedFe = [{
      repoKey: 'fe', repoPath: '/proj/fe', branch: 'uat/pan-older-0610', baseSha: 'a', targetBranch: 'main',
      worktreePath: '/proj/workspaces/uat-pan-older-0610/fe', mergeOrder: 0, promotedAt: '2026-06-10T02:45:00.000Z', mergeSha: 'm1',
    }];
    const deps = makeDeps([
      gen('uat/pan-newest-0610', 'ready', { createdAt: '2026-06-10T03:00:00.000Z' }),
      gen('uat/pan-older-0610', 'superseded', { createdAt: '2026-06-10T02:00:00.000Z', repos: landedFe }),
    ]);

    const result = await promoteUatGeneration('uat/pan-newest-0610', PROJ, deps);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.invalidated).toEqual([]);
    expect(deps.map.get('uat/pan-older-0610')!.status).toBe('superseded');
    expect(deps.teardowns).not.toContain('uat/pan-older-0610');
  });

  it('PAN-5995: re-reads each sibling, so one stamped during an earlier teardown is not voided', async () => {
    const deps = makeDeps([
      gen('uat/pan-newest-0610', 'ready', { createdAt: '2026-06-10T03:00:00.000Z' }),
      gen('uat/pan-older-0610', 'superseded', { createdAt: '2026-06-10T02:00:00.000Z' }),
      gen('uat/pan-oldest-0610', 'superseded', { createdAt: '2026-06-10T01:00:00.000Z' }),
    ]);
    // While pan-older's stack comes down, a promote of pan-oldest lands its fe repo.
    deps.teardownStack = async (g) => {
      deps.teardowns.push(g.name);
      if (g.name === 'uat/pan-older-0610') {
        deps.map.set('uat/pan-oldest-0610', gen('uat/pan-oldest-0610', 'superseded', {
          createdAt: '2026-06-10T01:00:00.000Z',
          repos: [{
            repoKey: 'fe', repoPath: '/proj/fe', branch: 'uat/pan-oldest-0610', baseSha: 'a', targetBranch: 'main',
            worktreePath: '/proj/workspaces/uat-pan-oldest-0610/fe', mergeOrder: 0, promotedAt: '2026-06-10T03:30:00.000Z', mergeSha: 'm1',
          }],
        }));
      }
    };

    const result = await promoteUatGeneration('uat/pan-newest-0610', PROJ, deps);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.invalidated).toEqual(['uat/pan-older-0610']);
    expect(deps.map.get('uat/pan-oldest-0610')!.status).toBe('superseded');
    expect(deps.teardowns).not.toContain('uat/pan-oldest-0610');
  });

  it('invalidates every other live generation (main moved) and tears their stacks down', async () => {
    const deps = makeDeps([
      gen('uat/pan-newest-0610', 'ready', { createdAt: '2026-06-10T03:00:00.000Z' }),
      gen('uat/pan-older-0610', 'superseded', { createdAt: '2026-06-10T02:00:00.000Z', stackStartedAt: '2026-06-10T02:30:00.000Z' }),
      gen('uat/pan-dead-0610', 'invalidated', { createdAt: '2026-06-10T01:00:00.000Z' }),
    ]);

    // PAN-5966: only the ready batch merges; the superseded sibling is voided by it.
    const result = await promoteUatGeneration('uat/pan-newest-0610', PROJ, deps);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.invalidated).toEqual(['uat/pan-older-0610']);
    expect(deps.map.get('uat/pan-older-0610')!.status).toBe('invalidated');
    // PAN-4753 WI-3: the sibling says why.
    expect(deps.map.get('uat/pan-older-0610')!.statusReason).toBe('uat/pan-newest-0610 was merged to main');
    // PAN-5364: and names the merged batch in a structured field.
    expect(deps.map.get('uat/pan-older-0610')!.voidedBy).toBe('uat/pan-newest-0610');
    expect(deps.map.get('uat/pan-newest-0610')!.status).toBe('promoted');
    // already-invalidated rows untouched
    expect(deps.map.get('uat/pan-dead-0610')!.status).toBe('invalidated');
    expect(deps.map.get('uat/pan-dead-0610')!.voidedBy ?? null).toBeNull();
    expect(deps.teardowns).toEqual(expect.arrayContaining(['uat/pan-older-0610', 'uat/pan-newest-0610']));
  });

  it('PAN-5966: refuses an older superseded generation before any git work, even while its base still matches', async () => {
    const deps = makeDeps([gen('uat/pan-sea-monkey-0610', 'superseded')]);
    const result = await promoteUatGeneration('uat/pan-sea-monkey-0610', PROJ, deps);
    expect(result).toMatchObject({ success: false, reason: 'wrong-status' });
    expect(deps.merges).toHaveLength(0);
    expect(deps.fired).toEqual([]);
  });

  it('PAN-5966: marks the generation as promoting for the whole run, and clears the mark after', async () => {
    const deps = makeDeps([gen('uat/pan-otter-0610')]);
    const seen: boolean[] = [];
    const fire = deps.firePostMerge;
    deps.firePostMerge = (issueId, options) => { seen.push(isUatGenerationPromoting('uat/pan-otter-0610')); return fire(issueId, options); };

    const result = await promoteUatGeneration('uat/pan-otter-0610', PROJ, deps);

    expect(result.success).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(isUatGenerationPromoting('uat/pan-otter-0610')).toBe(false);
  });

  it('PAN-5966: refuses a second promote of the same batch while the first runs, and keeps the first run\'s mark', async () => {
    const deps = makeDeps([gen('uat/pan-otter-0610')]);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fire = deps.firePostMerge;
    let second: Awaited<ReturnType<typeof promoteUatGeneration>> | undefined;
    deps.firePostMerge = (issueId, options) => {
      if (!second) {
        // Mid-run: a second promote of the same batch arrives.
        void promoteUatGeneration('uat/pan-otter-0610', PROJ, deps).then((r) => { second = r; release(); });
      }
      return fire(issueId, options);
    };

    const first = await promoteUatGeneration('uat/pan-otter-0610', PROJ, deps);
    await gate;

    expect(first.success).toBe(true);
    expect(second).toMatchObject({ success: false, reason: 'wrong-status', message: 'uat/pan-otter-0610 is already being merged to main' });
    expect(deps.merges).toHaveLength(1);
    expect(isUatGenerationPromoting('uat/pan-otter-0610')).toBe(false);
  });

  it('PAN-5966: refuses an invalidated generation before any git work', async () => {
    const deps = makeDeps([gen('uat/min-dune-1128-3', 'invalidated')]);
    const result = await promoteUatGeneration('uat/min-dune-1128-3', PROJ, deps);
    expect(result).toMatchObject({ success: false, reason: 'wrong-status' });
    expect(deps.merges).toHaveLength(0);
  });

  it('reports members whose post-merge was already in flight', async () => {
    const deps = makeDeps([gen('uat/pan-x-0610')]);
    deps.firePostMerge = (issueId) => issueId !== 'PAN-2';
    const result = await promoteUatGeneration('uat/pan-x-0610', PROJ, deps);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.postMergeStarted).toEqual(['PAN-1']);
  });

  it('notes conflict resolutions in the merge message', () => {
    const g = gen('uat/pan-res-0610', 'ready', {
      resolutions: [{ issueIds: ['PAN-2', 'PAN-1'], files: ['x.ts'], commitSha: 'c1' }],
    });
    const message = buildPromoteMergeMessage(g);
    expect(message).toMatch(/^Merge UAT batch/);
    expect(message).toContain('uat-assembly conflict resolution');
    expect(message).toContain('PAN-2 <-> PAN-1');
  });
});

describe('promoteUatGeneration — rejections (no git mutation)', () => {
  it('rejects a moved base ONLY when main\'s new commits overlap the batch files', async () => {
    const deps = makeDeps([gen('uat/pan-stale-0610')], {
      mainSha: 'newer-main-sha',
      mainChangedFiles: ['src/feature-a.ts', 'docs/unrelated.md'],
      batchChangedFiles: ['src/feature-a.ts', 'src/feature-b.ts'],
    });

    const result = await promoteUatGeneration('uat/pan-stale-0610', PROJ, deps);

    expect(result).toMatchObject({ success: false, reason: 'stale-base' });
    if (result.success) return;
    expect(result.message).toContain('src/feature-a.ts');
    expect(result.message).toContain('reassembles automatically');
    expect(deps.merges).toHaveLength(0);
    expect(deps.fired).toEqual([]);
    expect(deps.map.get('uat/pan-stale-0610')!.status).toBe('ready');
  });

  it('proceeds on a moved base when main\'s new commits are disjoint from the batch', async () => {
    // First live run (2026-06-10): the flywheel lands strike commits on main
    // continuously; requiring exact base equality made ready batches almost
    // never promotable. Disjoint movement is safe — the tested member files
    // are untouched and the no-ff merge still hard-fails on real conflicts.
    const deps = makeDeps([gen('uat/pan-moved-0610')], {
      mainSha: 'newer-main-sha',
      mainChangedFiles: ['docs/flywheel-tick.md', '.pan/specs/x.xbrief.json'],
      batchChangedFiles: ['src/feature-a.ts', 'src/feature-b.ts'],
    });

    const result = await promoteUatGeneration('uat/pan-moved-0610', PROJ, deps);

    expect(result.success).toBe(true);
    expect(deps.merges).toHaveLength(1);
    expect(deps.map.get('uat/pan-moved-0610')!.status).toBe('promoted');
  });

  it('refuses a batch containing a member the pipeline has not cleared to merge (PAN-1759)', async () => {
    // RUN-20: the orchestrator tagged a mid-review issue with a merge verb and
    // it rode into a ready batch. Promote must refuse regardless of how the
    // member got in.
    const deps = makeDeps([gen('uat/pan-otter-0611')], {
      ineligible: { 'PAN-2': 'review is reviewing' },
    });

    const result = await promoteUatGeneration('uat/pan-otter-0611', PROJ, deps);

    expect(result).toMatchObject({ success: false, reason: 'member-not-ready' });
    if (result.success) return;
    expect(result.message).toContain('PAN-2 (review is reviewing)');
    expect(deps.merges).toHaveLength(0);
    expect(deps.fired).toEqual([]);
    expect(deps.map.get('uat/pan-otter-0611')!.status).toBe('ready');
  });

  it('rejects unknown names and non-promotable statuses', async () => {
    const deps = makeDeps([
      gen('uat/pan-building-0610', 'assembling'),
      gen('uat/pan-done-0610', 'promoted'),
    ]);

    expect((await promoteUatGeneration('uat/pan-ghost-0610', PROJ, deps))).toMatchObject({ success: false, reason: 'not-found' });
    expect((await promoteUatGeneration('uat/pan-building-0610', PROJ, deps))).toMatchObject({ success: false, reason: 'wrong-status' });
    expect((await promoteUatGeneration('uat/pan-done-0610', PROJ, deps))).toMatchObject({ success: false, reason: 'wrong-status' });
    expect(deps.merges).toHaveLength(0);
  });

  it('surfaces merge/push failure without flipping status or firing post-merge', async () => {
    const deps = makeDeps([gen('uat/pan-race-0610')], { failMerge: true });

    const result = await promoteUatGeneration('uat/pan-race-0610', PROJ, deps);

    expect(result).toMatchObject({ success: false, reason: 'merge-failed' });
    expect(deps.map.get('uat/pan-race-0610')!.status).toBe('ready');
    expect(deps.fired).toEqual([]);
    expect(deps.teardowns).toEqual([]);
  });
});

it('does not merge a batch of a project of another dashboard (PAN-7850)', async () => {
  const deps = makeDeps([gen('uat/pan-elm-0610')]);
  const fetchMain = vi.spyOn(deps.git, 'fetchMain');
  const restore = usersHomeInUse();
  try {
    expect(await promoteUatGeneration('uat/pan-elm-0610', PROJ, deps)).toMatchObject({ success: false, reason: 'not-responsible', message: expect.stringContaining('only looks at /proj') });
    expect(fetchMain).not.toHaveBeenCalled();
    expect(deps.merges).toEqual([]);
  } finally {
    restore();
  }
});
