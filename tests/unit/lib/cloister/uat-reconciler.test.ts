/**
 * Tests for the UAT generation reconciler (PAN-1737).
 * Fake deps; deterministic clock via deps.now.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  reconcileUatGenerations,
  FAILED_RETRY_BACKOFF_MS,
  FAILED_STREAK_WINDOW_MS,
  STUCK_ASSEMBLING_MS,
  type UatReconcilerDeps,
} from '../../../../src/lib/cloister/uat-reconciler.js';
import type { ReadyFeature } from '../../../../src/lib/cloister/uat-generation-engine.js';
import type { UatGeneration, UatGenerationStatus } from '../../../../src/lib/database/uat-generations-db.js';
import { makeUniqueUatCandidateName } from '../../../../src/lib/cloister/uat-candidate-name.js';
import { generationFolderName } from '../../../../src/lib/cloister/uat-generation-engine.js';
import { chooseBatch } from '../../../../src/lib/cloister/batch-window.js';
import { safeBranchName, safeGenerationWorktreePath } from '../../../../src/lib/cloister/uat-generation-deps.js';
import { isBookkeepingOnlyMove, type BaseMove } from '../../../../src/lib/cloister/bookkeeping-paths.js';
import { withUatGenerationPromoting } from '../../../../src/lib/cloister/uat-promote-inflight.js';

const MAIN = 'main-sha-1';
const T0 = Date.parse('2026-06-10T12:00:00.000Z');

// Each test gets its own projectRoot so the module-level single-flight map
// never couples tests together.
let projSeq = 0;
function freshProject(): string {
  projSeq += 1;
  return `/proj-${projSeq}`;
}

const READY: ReadyFeature[] = [
  { issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1' },
  { issueId: 'PAN-2', title: 'Second', branch: 'feature/pan-2' },
];

function gen(projectRoot: string, name: string, status: UatGenerationStatus, overrides: Partial<UatGeneration> = {}): UatGeneration {
  return {
    name, worktreePath: `${projectRoot}/workspaces/x`, projectRoot,
    baseSha: MAIN, status,
    members: [
      { issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 },
      { issueId: 'PAN-2', title: 'Second', branch: 'feature/pan-2', headSha: 'h2', mergeOrder: 2 },
    ],
    heldOut: [], resolutions: [], stackStartedAt: null,
    createdAt: '2026-06-10T11:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(projectRoot: string, options: {
  enabled?: boolean;
  readySet?: ReadyFeature[] | null;
  rows?: UatGeneration[];
  headShas?: Record<string, string>;
  assembleStatus?: UatGenerationStatus;
  containedNames?: string[];
  holdsForUat?: boolean;
  mergesPerPr?: (feature: ReadyFeature) => boolean | Promise<boolean>;
  /** PAN-5356 fake git: commits on main since a base SHA, each a list of touched paths. */
  commitsSince?: Record<string, string[][]>;
  /** PAN-5356 fake git: files each uat branch changes. */
  batchFiles?: Record<string, string[]>;
  baseMoveCheck?: UatReconcilerDeps['isBookkeepingOnlyBaseMove'];
} = {}): UatReconcilerDeps & {
  rows: Map<string, UatGeneration>;
  assembled: ReadyFeature[][];
  teardowns: string[];
  cleanups: number[];
  logs: string[];
  baseMoves: BaseMove[];
} {
  const rows = new Map((options.rows ?? []).map((g) => [g.name, g]));
  const baseMoves: BaseMove[] = [];
  const commitsSince = options.commitsSince;
  const fakeGitBaseMove = commitsSince
    ? async (move: BaseMove) => {
      baseMoves.push(move);
      const commits = commitsSince[move.fromSha];
      if (!commits || move.toSha !== MAIN) return false; // not an ancestor of main
      const batch = move.batchBranch ? options.batchFiles?.[move.batchBranch] ?? [] : [];
      return isBookkeepingOnlyMove(commits.flat(), batch);
    }
    : undefined;
  const baseMoveCheck = options.baseMoveCheck ?? fakeGitBaseMove;
  const assembled: ReadyFeature[][] = [];
  const teardowns: string[] = [];
  const cleanups: number[] = [];
  const logs: string[] = [];
  let assembleSeq = 0;
  return {
    rows, assembled, teardowns, cleanups, logs, baseMoves,
    isEnabled: () => options.enabled ?? true,
    getReadySet: async () => options.readySet === undefined ? READY : options.readySet,
    getMainHeadSha: async () => MAIN,
    getBranchHeadSha: async (branch) => options.headShas?.[branch] ?? (branch === 'feature/pan-1' ? 'h1' : 'h2'),
    isGenerationContainedInMain: async (generation) => options.containedNames?.includes(generation.name) ?? false,
    store: {
      insert: (g) => { rows.set(g.name, { ...g, createdAt: '', updatedAt: '' }); },
      update: (name, patch) => {
        const existing = rows.get(name);
        if (!existing) throw new Error(`not found: ${name}`);
        rows.set(name, { ...existing, ...patch } as UatGeneration);
      },
      listNames: () => [...rows.keys()],
      listChain: (root, statuses) =>
        [...rows.values()]
          .filter((g) => g.projectRoot === root)
          .filter((g) => !statuses || statuses.includes(g.status))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    },
    assemble: async (features) => {
      assembled.push([...features]);
      assembleSeq += 1;
      const g = gen(projectRoot, `uat/pan-new-${assembleSeq}-0610`, options.assembleStatus ?? 'ready');
      rows.set(g.name, g);
      return g;
    },
    teardownStack: async (g) => { teardowns.push(g.name); },
    cleanup: async () => { cleanups.push(1); },
    ...(options.holdsForUat !== undefined ? { holdsForUat: () => options.holdsForUat! } : {}),
    ...(options.mergesPerPr ? { mergesPerPr: options.mergesPerPr } : {}),
    ...(baseMoveCheck ? { isBookkeepingOnlyBaseMove: baseMoveCheck } : {}),
    now: () => T0,
    log: (message) => { logs.push(message); },
  };
}

describe('terminal promoted generations', () => {
  it('stamps contained live branches promoted before stale invalidation', async () => {
    const proj = freshProject();
    const name = 'uat/pan-sable-0816';
    const promoted = gen(proj, name, 'ready');
    const deps = makeDeps(proj, { rows: [promoted], readySet: [], containedNames: [name] });

    await reconcileUatGenerations(proj, deps);
    expect(deps.rows.get(name)).toMatchObject({ status: 'promoted', members: promoted.members });
    expect(deps.teardowns).toEqual([]);
    expect(deps.logs).toContain(`[uat-reconciler] stamping ${name} promoted — branch is contained in main`);

    await reconcileUatGenerations(proj, deps);
    expect(deps.rows.get(name)?.status).toBe('promoted');
  });

  it('mints a same-day suffix without replacing the promoted name', () => {
    const promoted = 'uat/pan-sable-0816';
    const next = makeUniqueUatCandidateName({
      label: 'pan', dateIso: '2026-08-16T12:00:00Z', codenames: ['sable'], pick: () => 0,
    }, [promoted]);

    expect(next).toBe('uat/pan-sable-0816-2');
    expect(safeBranchName(next, 'uat')).toBe(next);
    const folder = generationFolderName(next);
    expect(safeGenerationWorktreePath('/project', `/project/workspaces/${folder}`)).toBe(`/project/workspaces/${folder}`);
    expect(folder).toBe('uat-pan-sable-0816-2');
  });
});

describe('gates', () => {
  it('never assembles when the merge train is disabled', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { enabled: false });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('disabled');
    expect(deps.assembled).toHaveLength(0);
  });

  it('no-ops when there is no active flywheel run (null ready set)', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: null });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('no-queue');
    expect(deps.assembled).toHaveLength(0);
  });
});

describe('first assembly', () => {
  it('assembles a generation when nothing live answers the ready set', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj);
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(deps.assembled).toEqual([READY]);
    expect(deps.cleanups.length).toBeGreaterThan(0);
  });

  it('reports assembly-failed when the engine returns a failed generation', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { assembleStatus: 'failed' });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembly-failed');
  });
});

describe('idle matching', () => {
  it('does nothing when a live generation matches members, heads, and base', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { rows: [gen(proj, 'uat/pan-otter-0610', 'ready')] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('idle');
    expect(deps.assembled).toHaveLength(0);
  });

  it('PAN-5966: a superseded generation matching the desired set does not answer it — it can never merge', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { rows: [gen(proj, 'uat/pan-otter-0610', 'superseded')] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
  });

  it('a generation that held a feature out still answers the same desired set', async () => {
    const proj = freshProject();
    const g = gen(proj, 'uat/pan-otter-0610', 'ready', {
      members: [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }],
      heldOut: [{ issueId: 'PAN-2', branch: 'feature/pan-2', headSha: 'h2', reason: 'unresolvable conflict' }],
    });
    const deps = makeDeps(proj, { rows: [g] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('idle');
  });
});

describe('growth and invalidation', () => {
  it('a new ready feature triggers a superset assembly while the current stays live', async () => {
    const proj = freshProject();
    const current = gen(proj, 'uat/pan-otter-0610', 'ready');
    const bigger = [...READY, { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' }];
    const deps = makeDeps(proj, { rows: [current], readySet: bigger, headShas: { 'feature/pan-3': 'h3' } });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);
    // current is a valid SUBSET off the same base — not invalidated here
    // (the engine flips it to superseded when the new one reaches ready)
    expect(result.invalidated).toEqual([]);
  });

  it('keeps a ready generation testable when main merely advances — assembles a fresh one instead', async () => {
    // First live run (2026-06-10): an active flywheel lands strike commits on
    // main continuously; invalidating on base movement churned every ready
    // batch to death. Base movement must trigger REASSEMBLY, not destruction —
    // promote enforces moved-base safety via the member-file overlap check.
    const proj = freshProject();
    const aged = gen(proj, 'uat/pan-old-0610', 'ready', { baseSha: 'older-main', stackStartedAt: '2026-06-10T10:00:00.000Z' });
    const deps = makeDeps(proj, { rows: [aged] });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get('uat/pan-old-0610')!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
    expect(result.action).toBe('assembled'); // fresh superset off current main
  });

  it('invalidates when a member leaves the queue or its branch gains commits', async () => {
    const proj = freshProject();
    const memberLeft = gen(proj, 'uat/pan-left-0610', 'ready');
    const deps1 = makeDeps(proj, {
      rows: [memberLeft],
      readySet: [READY[0]!],
    });
    const r1 = await reconcileUatGenerations(proj, deps1);
    expect(r1.invalidated).toEqual(['uat/pan-left-0610']);

    const proj2 = freshProject();
    const branchMoved = gen(proj2, 'uat/pan-moved-0610', 'ready');
    const deps2 = makeDeps(proj2, { rows: [branchMoved], headShas: { 'feature/pan-2': 'h2-NEW' } });
    const r2 = await reconcileUatGenerations(proj2, deps2);
    expect(r2.invalidated).toEqual(['uat/pan-moved-0610']);
  });

  it('held-out drift triggers reassembly, never invalidation of the testable batch', async () => {
    // Held-out features are not in the tree — their branch moving (a retry
    // chance) or leaving the queue must spawn a fresh generation while the
    // current one stays UAT-able.
    const proj = freshProject();
    const heldOut = gen(proj, 'uat/pan-held-0610', 'ready', {
      members: [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }],
      heldOut: [{ issueId: 'PAN-2', branch: 'feature/pan-2', headSha: 'h2', reason: 'unresolvable conflict' }],
    });
    const deps = makeDeps(proj, { rows: [heldOut], headShas: { 'feature/pan-2': 'h2-NEW' } });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get('uat/pan-held-0610')!.status).toBe('ready');
    expect(result.action).toBe('assembled'); // retry chance for PAN-2 in a fresh generation
  });
});

describe('PAN-5356 bookkeeping-only base moves', () => {
  const SEQUENCE = ['.pan/backlog/sequence.md'];

  it('keeps the live generation when main moved by .pan/** commits only', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-1', 'ready', { baseSha: 'b2869b1f9d' });
    const deps = makeDeps(proj, {
      rows: [live],
      commitsSince: { b2869b1f9d: [SEQUENCE, SEQUENCE, ['.overdeck/memory/fact.md']] },
      batchFiles: { 'uat/pan-moss-1115-1': ['src/lib/a.ts', '.pan/specs/pan-1.xbrief.json'] },
    });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('idle');
    expect(deps.assembled).toHaveLength(0);
    expect(deps.rows.get('uat/pan-moss-1115-1')!.status).toBe('ready');
    expect(deps.baseMoves).toEqual([{ fromSha: 'b2869b1f9d', toSha: MAIN, batchBranch: 'uat/pan-moss-1115-1' }]);
    expect(deps.logs).toContain('[uat-reconciler] keeping uat/pan-moss-1115-1: main moved b2869b1f9 → main-sha- by bookkeeping commits only');
  });

  it('re-assembles when a commit since the base touches src/**', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-2', 'ready', { baseSha: 'b3c10e9a0e' });
    const deps = makeDeps(proj, { rows: [live], commitsSince: { b3c10e9a0e: [['src/lib/cloister/uat-reconciler.ts']] } });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get('uat/pan-moss-1115-2')!.status).toBe('ready');
  });

  it('re-assembles when bookkeeping and code commits are mixed', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-3', 'ready', { baseSha: '4cdae38f2d' });
    const deps = makeDeps(proj, {
      rows: [live],
      commitsSince: { '4cdae38f2d': [SEQUENCE, ['.pan/specs/x.json', 'src/index.ts'], SEQUENCE] },
    });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
  });

  it('re-assembles when a bookkeeping commit touches a file the batch also changes (promote would refuse it)', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-4', 'ready', { baseSha: 'b96fbec622' });
    const deps = makeDeps(proj, {
      rows: [live],
      commitsSince: { b96fbec622: [SEQUENCE] },
      batchFiles: { 'uat/pan-moss-1115-4': ['src/a.ts', '.pan/backlog/sequence.md'] },
    });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
  });

  it('re-assembles when the base is no longer an ancestor of main (main rewound)', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-5', 'ready', { baseSha: 'orphan-base' });
    const deps = makeDeps(proj, { rows: [live], commitsSince: {} });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
  });

  it('re-assembles when the git check rejects, as before PAN-5356', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-6', 'ready', { baseSha: 'older-main' });
    const deps = makeDeps(proj, { rows: [live], baseMoveCheck: async () => { throw new Error('fetch failed'); } });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
  });

  it('skips the git check when members already differ', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-moss-1115-7', 'ready', { baseSha: '0929f7ec19' });
    const deps = makeDeps(proj, {
      rows: [live],
      headShas: { 'feature/pan-1': 'h1-NEW' },
      commitsSince: { '0929f7ec19': [SEQUENCE] },
    });

    await reconcileUatGenerations(proj, deps);

    expect(deps.baseMoves).toEqual([]);
  });

  it('a recent failure still backs off across bookkeeping-only churn', async () => {
    const proj = freshProject();
    const failed = gen(proj, 'uat/pan-failed-1115', 'failed', {
      baseSha: 'ad851b2807',
      updatedAt: new Date(T0 - FAILED_RETRY_BACKOFF_MS / 2).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [failed], commitsSince: { ad851b2807: [SEQUENCE] } });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('backoff');
    // A failed row is never promoted, so no batch-file overlap is asked for.
    expect(deps.baseMoves).toEqual([{ fromSha: 'ad851b2807', toSha: MAIN }]);
  });

  it('ignores the check for polyrepo composite anchors', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-poly-1115', 'ready', { baseSha: 'fe@old api@old' });
    const deps = makeDeps(proj, { rows: [live], commitsSince: { 'fe@old api@old': [SEQUENCE] } });
    deps.getBaseAnchor = async () => MAIN;
    deps.getFeatureAnchor = async (f) => (f.branch === 'feature/pan-1' ? 'h1' : 'h2');

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.baseMoves).toEqual([]);
  });
});

describe('PAN-3083 passed and ready review intents', () => {
  it('keeps the generation live when the stale intent does not redispatch review', async () => {
    const proj = freshProject();
    const current = gen(proj, 'uat/pan-stable-0725', 'ready', {
      members: [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }],
    });
    const deps = makeDeps(proj, { rows: [current], readySet: [READY[0]!] });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('idle');
    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(current.name)?.status).toBe('ready');
  });

  it('invalidates the generation when the member genuinely leaves the ready queue', async () => {
    const proj = freshProject();
    const current = gen(proj, 'uat/pan-left-0725', 'ready', {
      members: [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }],
    });
    const deps = makeDeps(proj, { rows: [current], readySet: [] });
    const log = vi.fn();
    deps.log = log;

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([current.name]);
    expect(deps.rows.get(current.name)?.status).toBe('invalidated');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('PAN-1 is no longer ready to merge'));
  });
});

describe('single-flight, stuck assemblies, backoff', () => {
  it('respects an in-flight assembling generation', async () => {
    const proj = freshProject();
    const assembling = gen(proj, 'uat/pan-building-0610', 'assembling', {
      createdAt: new Date(T0 - 60_000).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [assembling] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('in-flight');
    expect(deps.assembled).toHaveLength(0);
  });

  it('marks an assembling generation failed when it makes NO PROGRESS past the cap', async () => {
    // Stuck = updated_at staleness, not total age — the engine bumps the row
    // every member step, so a slow multi-conflict batch is alive, not stuck.
    const proj = freshProject();
    const stuck = gen(proj, 'uat/pan-stuck-0610', 'assembling', {
      createdAt: new Date(T0 - STUCK_ASSEMBLING_MS - 7200_000).toISOString(),
      updatedAt: new Date(T0 - STUCK_ASSEMBLING_MS - 1000).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [stuck] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(deps.rows.get('uat/pan-stuck-0610')!.status).toBe('failed');
    expect(result.action).toBe('assembled');
  });

  it('does NOT kill a slow-but-alive assembly (old created_at, fresh updated_at)', async () => {
    const proj = freshProject();
    const slow = gen(proj, 'uat/pan-slow-0610', 'assembling', {
      createdAt: new Date(T0 - STUCK_ASSEMBLING_MS - 7200_000).toISOString(),
      updatedAt: new Date(T0 - 60_000).toISOString(), // progressed a minute ago
    });
    const deps = makeDeps(proj, { rows: [slow] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(deps.rows.get('uat/pan-slow-0610')!.status).toBe('assembling');
    expect(result.action).toBe('in-flight'); // respected as live
  });

  it('backs off after a recent failure for the same desired input', async () => {
    const proj = freshProject();
    const failed = gen(proj, 'uat/pan-failed-0610', 'failed', {
      updatedAt: new Date(T0 - FAILED_RETRY_BACKOFF_MS / 2).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [failed] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('backoff');
    expect(deps.assembled).toHaveLength(0);
  });

  it('backs off after a recent held-out failure for the same branch heads', async () => {
    const proj = freshProject();
    const failed = gen(proj, 'uat/pan-held-failed-0610', 'failed', {
      members: [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }],
      heldOut: [{ issueId: 'PAN-2', branch: 'feature/pan-2', headSha: 'h2', reason: 'unresolvable conflict' }],
      updatedAt: new Date(T0 - FAILED_RETRY_BACKOFF_MS / 2).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [failed] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('backoff');
    expect(deps.assembled).toHaveLength(0);
  });

  it('retries after the backoff window, and force bypasses backoff entirely', async () => {
    const proj = freshProject();
    const failed = gen(proj, 'uat/pan-failed-0610', 'failed', {
      updatedAt: new Date(T0 - FAILED_RETRY_BACKOFF_MS - 1000).toISOString(),
    });
    const deps = makeDeps(proj, { rows: [failed] });
    expect((await reconcileUatGenerations(proj, deps)).action).toBe('assembled');

    const proj2 = freshProject();
    const recent = gen(proj2, 'uat/pan-failed2-0610', 'failed', {
      updatedAt: new Date(T0 - 1000).toISOString(),
    });
    const deps2 = makeDeps(proj2, { rows: [recent] });
    expect((await reconcileUatGenerations(proj2, deps2, { force: true })).action).toBe('assembled');
  });

  it('force also reassembles when a live generation already matches', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { rows: [gen(proj, 'uat/pan-otter-0610', 'ready')] });
    const result = await reconcileUatGenerations(proj, deps, { force: true });
    expect(result.action).toBe('assembled');
  });

  it('concurrent ticks for the same project collapse to one', async () => {
    const proj = freshProject();
    let release: () => void = () => {};
    const blocked = new Promise<void>((r) => { release = r; });
    const deps = makeDeps(proj);
    const slowAssemble = deps.assemble;
    deps.assemble = async (features) => { await blocked; return slowAssemble(features); };

    const first = reconcileUatGenerations(proj, deps);
    const second = await reconcileUatGenerations(proj, deps);
    expect(second.action).toBe('in-flight');
    release();
    expect((await first).action).toBe('assembled');
    expect(deps.assembled).toHaveLength(1);
  });
});

describe('consecutive-failure cutoff (PAN-3963)', () => {
  // Failures within the last few hours of T0 (12:00), inside FAILED_STREAK_WINDOW_MS.
  const failedRow = (proj: string, name: string, hour: number, day = '2026-06-10') =>
    gen(proj, name, 'failed', {
      createdAt: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
      updatedAt: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
    });

  it('stops re-assembling after three consecutive failed assemblies', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, {
      rows: [
        failedRow(proj, 'uat/pan-f1-0610', 9),
        failedRow(proj, 'uat/pan-f2-0610', 10),
        failedRow(proj, 'uat/pan-f3-0610', 11),
      ],
    });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembly-blocked');
    expect(deps.assembled).toHaveLength(0);
    expect(deps.logs.some((m) => m.includes('BLOCKED') && m.includes('uat/pan-f3-0610'))).toBe(true);
  });

  it('still assembles below the cutoff, and a newer non-failed row breaks the streak', async () => {
    const proj = freshProject();
    const twoFailures = makeDeps(proj, {
      rows: [failedRow(proj, 'uat/pan-f1-0610', 9), failedRow(proj, 'uat/pan-f2-0610', 10)],
    });
    expect((await reconcileUatGenerations(proj, twoFailures)).action).toBe('assembled');

    const proj2 = freshProject();
    const brokenStreak = makeDeps(proj2, {
      rows: [
        failedRow(proj2, 'uat/pan-f1-0610', 9),
        failedRow(proj2, 'uat/pan-f2-0610', 10),
        failedRow(proj2, 'uat/pan-f3-0610', 11),
        gen(proj2, 'uat/pan-otter-0610', 'invalidated', { createdAt: '2026-06-10T11:30:00.000Z' }),
      ],
    });
    expect((await reconcileUatGenerations(proj2, brokenStreak)).action).toBe('assembled');
  });

  it('force bypasses the cutoff — the operator retry lever after the cause is fixed', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, {
      rows: [
        failedRow(proj, 'uat/pan-f1-0610', 9),
        failedRow(proj, 'uat/pan-f2-0610', 10),
        failedRow(proj, 'uat/pan-f3-0610', 11),
      ],
    });
    expect((await reconcileUatGenerations(proj, deps, { force: true })).action).toBe('assembled');
  });
  it('PAN-4598: failures older than the window expire, so a UAT-held lone feature assembles again', async () => {
    // The live latch: three failed rows from weeks ago, nothing newer.
    const proj = freshProject();
    const deps = makeDeps(proj, {
      readySet: [READY[0]!],
      holdsForUat: true,
      rows: [
        failedRow(proj, 'uat/pan-f1-0520', 16, '2026-05-20'),
        failedRow(proj, 'uat/pan-f2-0520', 17, '2026-05-20'),
        failedRow(proj, 'uat/pan-f3-0520', 18, '2026-05-20'),
      ],
    });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1']);
    expect(deps.logs.some((m) => m.includes('BLOCKED'))).toBe(false);
  });

  it('PAN-4598: only failures inside the window count toward the streak', async () => {
    // Two recent failures on top of an old one: below the cutoff, so it assembles.
    const proj = freshProject();
    const mixed = makeDeps(proj, {
      readySet: [READY[0]!],
      holdsForUat: true,
      rows: [
        failedRow(proj, 'uat/pan-f0-0610', 5),
        failedRow(proj, 'uat/pan-f1-0610', 10),
        failedRow(proj, 'uat/pan-f2-0610', 11),
      ],
    });
    expect((await reconcileUatGenerations(proj, mixed)).action).toBe('assembled');

    // Three failures just inside the window stay blocked.
    const proj2 = freshProject();
    const recent = makeDeps(proj2, {
      readySet: [READY[0]!],
      holdsForUat: true,
      rows: [
        failedRow(proj2, 'uat/pan-f1-0610', 7),
        failedRow(proj2, 'uat/pan-f2-0610', 8),
        failedRow(proj2, 'uat/pan-f3-0610', 9),
      ],
    });
    expect(T0 - Date.parse('2026-06-10T07:00:00.000Z')).toBeLessThan(FAILED_STREAK_WINDOW_MS);
    expect((await reconcileUatGenerations(proj2, recent)).action).toBe('assembly-blocked');
  });
});

describe('empty queue', () => {
  it('is idle (after invalidation rules) when the ready set is empty', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: [] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('idle');
    expect(deps.assembled).toHaveLength(0);
  });

  it('an empty queue invalidates generations whose members all merged away', async () => {
    const proj = freshProject();
    // members no longer in the (empty) desired set → stale
    const leftover = gen(proj, 'uat/pan-leftover-0610', 'ready');
    const deps = makeDeps(proj, { rows: [leftover], readySet: [] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.invalidated).toEqual(['uat/pan-leftover-0610']);
    expect(result.action).toBe('idle');
  });
});

describe('ready set unavailable (PAN-4753 WI-4)', () => {
  it('a ready-set read that throws leaves the live batch, its stack and its row untouched', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-live-0610', 'ready');
    const deps = makeDeps(proj, { rows: [live] });
    deps.getReadySet = async () => { throw new Error('ready set unavailable for /repos/myn/api: the GitLab MR listing could not be read'); };

    await expect(reconcileUatGenerations(proj, deps)).rejects.toThrow(/ready set unavailable/);

    expect(deps.rows.get('uat/pan-live-0610')?.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
    expect(deps.assembled).toEqual([]);
    // The single-flight slot is released, so the next tick runs.
    deps.getReadySet = async () => READY;
    await expect(reconcileUatGenerations(proj, deps)).resolves.toMatchObject({ invalidated: [] });
  });
});

describe('PAN-3965 no batch for a single ready feature', () => {
  it('assembles no generation when exactly one feature is ready and the project does not hold for UAT', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: [READY[0]!], holdsForUat: false });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('single-feature');
    expect(result.generation).toBeUndefined();
    expect(deps.assembled).toEqual([]);
    expect(deps.rows.size).toBe(0);
    expect(deps.logs.join('\n')).toContain('merges directly');
  });

  it('a project that holds merges for UAT still gets a batch for one ready feature', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: [READY[0]!], holdsForUat: true });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.assembled).toHaveLength(1);
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1']);
  });

  it('asks about the lone ready feature, so a per-issue UAT hold gets its batch (review of #3993, M4)', async () => {
    const proj = freshProject();
    const asked: string[] = [];
    const deps = {
      ...makeDeps(proj, { readySet: [READY[0]!] }),
      // An async per-issue decision: the issue carries `hold-for-uat` in an `auto` project.
      holdsForUat: async (feature: ReadyFeature) => {
        asked.push(feature.issueId);
        return true;
      },
    };

    const result = await reconcileUatGenerations(proj, deps);

    expect(asked).toEqual(['PAN-1']);
    expect(result.action).toBe('assembled');
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1']);
  });

  it('assembles exactly one generation when two features are ready, held or not', async () => {
    for (const holdsForUat of [false, true]) {
      const proj = freshProject();
      const deps = makeDeps(proj, { readySet: READY, holdsForUat });

      const result = await reconcileUatGenerations(proj, deps);

      expect(result.action).toBe('assembled');
      expect(deps.assembled).toHaveLength(1);
      expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
    }
  });

  it('assembles exactly one generation when two features are ready', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: READY });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.assembled).toHaveLength(1);
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
  });

  it('a forced rebuild with one ready feature still assembles nothing', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: [READY[0]!] });

    const result = await reconcileUatGenerations(proj, deps, { force: true });

    expect(result.action).toBe('single-feature');
    expect(deps.assembled).toEqual([]);
  });
});

describe('PAN-4970 per-PR partition', () => {
  // owner-rule.ac1 is covered in merge-path-owner.test.ts; these cover
  // reconciler-partition.ac1-ac6.

  it('drops a per-PR-owned feature from the ready set: single-feature action, reported in perPr', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, {
      readySet: READY, // PAN-1, PAN-2
      mergesPerPr: (f) => f.issueId === 'PAN-1',
    });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('single-feature');
    expect(deps.assembled).toEqual([]);
    expect(result.perPr).toEqual(['PAN-1']);
  });

  it('is idle, not blocked, when every ready feature is per-PR-owned — with and without force', async () => {
    for (const force of [false, true]) {
      const proj = freshProject();
      const deps = makeDeps(proj, { readySet: READY, mergesPerPr: () => true });

      const result = await reconcileUatGenerations(proj, deps, { force });

      expect(result.action).toBe('idle');
      expect(deps.assembled).toEqual([]);
      expect(result.perPr).toEqual(['PAN-1', 'PAN-2']);
    }
  });

  it('invalidates a live generation whose member is now per-PR-owned, with the per-PR reason', async () => {
    const proj = freshProject();
    const current = gen(proj, 'uat/pan-owned-0610', 'ready');
    const deps = makeDeps(proj, {
      rows: [current],
      readySet: READY,
      mergesPerPr: (f) => f.issueId === 'PAN-1',
    });
    const log = vi.fn();
    deps.log = log;

    const result = await reconcileUatGenerations(proj, deps);

    expect(deps.rows.get(current.name)?.status).toBe('invalidated');
    expect(result.invalidated).toEqual([current.name]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('PAN-1 merges through the per-PR auto-merge train'));
  });

  it('assembles only the batch-owned subset when one of three ready features is per-PR-owned', async () => {
    const proj = freshProject();
    const three = [...READY, { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' }];
    const deps = makeDeps(proj, {
      readySet: three,
      headShas: { 'feature/pan-3': 'h3' },
      mergesPerPr: (f) => f.issueId === 'PAN-3',
    });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.assembled).toHaveLength(1);
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
    expect(result.perPr).toEqual(['PAN-3']);
  });

  it('treats a synchronous throw, and separately a rejected promise, from mergesPerPr as false', async () => {
    for (const mergesPerPr of [
      (f: ReadyFeature) => { if (f.issueId === 'PAN-1') throw new Error('boom'); return false; },
      async (f: ReadyFeature) => { if (f.issueId === 'PAN-1') throw new Error('boom'); return false; },
    ]) {
      const proj = freshProject();
      const deps = makeDeps(proj, { readySet: READY, mergesPerPr });

      const result = await reconcileUatGenerations(proj, deps);

      expect(result.action).toBe('assembled');
      expect(deps.assembled).toHaveLength(1);
      expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
      expect(result.perPr).toEqual([]);
    }
  });

  it('with mergesPerPr omitted, behaves exactly as before (perPr always empty)', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: READY });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('assembled');
    expect(deps.assembled[0]!.map((f) => f.issueId)).toEqual(['PAN-1', 'PAN-2']);
    expect(result.perPr).toEqual([]);
  });
});

describe('batch window (PAN-4753 D4)', () => {
  const ONE: ReadyFeature[] = [{ issueId: 'PAN-1', title: 'First', branch: 'feature/pan-1' }];

  it('assembles nothing while the window says wait', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj);
    deps.selectBatch = async () => ({ wait: '2 of 3 ready; oldest waited 4 of 30 min' });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result).toMatchObject({ action: 'waiting', waitReason: '2 of 3 ready; oldest waited 4 of 30 min' });
    expect(deps.assembled).toEqual([]);
  });

  it('assembles exactly the features the window chose', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj);
    deps.selectBatch = async (features) => ({ features: [features[0]!] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(deps.assembled).toEqual([[READY[0]]]);
  });

  it('makes a one-member batch the window chose, despite the single-feature rule', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: ONE, holdsForUat: false });
    deps.selectBatch = async (features) => ({ features: [...features] });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(deps.assembled).toEqual([ONE]);
  });

  it('keeps today\'s single-feature rule when no window applies (null)', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { readySet: ONE, holdsForUat: false });
    deps.selectBatch = async () => null;
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('single-feature');
    expect(deps.assembled).toEqual([]);
  });

  it('after a drop, re-assembles the rest without the dropped member (real chooseBatch)', async () => {
    const proj = freshProject();
    const THREE: ReadyFeature[] = [
      ...READY,
      { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' },
    ];
    // The failed batch is invalidated; PAN-3 now merges per-PR.
    const failed = gen(proj, 'uat/pan-failed-0610', 'invalidated');
    const deps = makeDeps(proj, {
      rows: [failed],
      readySet: THREE,
      headShas: { 'feature/pan-1': 'h1', 'feature/pan-2': 'h2', 'feature/pan-3': 'h3' },
      mergesPerPr: (feature) => feature.issueId === 'PAN-3',
    });
    // Both survivors became ready 40 minutes ago, past the 30-minute wait.
    deps.selectBatch = async (features, live) => chooseBatch({
      features, live, size: 3, waitMs: 30 * 60_000, now: T0,
      readySince: new Map(features.map((f) => [f.issueId.toUpperCase(), T0 - 40 * 60_000])),
    });
    const result = await reconcileUatGenerations(proj, deps);
    expect(result.action).toBe('assembled');
    expect(result.perPr).toEqual(['PAN-3']);
    expect(deps.assembled).toEqual([READY]);
  });

  it('passes the live generations so a frozen batch is not rebuilt', async () => {
    const proj = freshProject();
    const live = gen(proj, 'uat/pan-live-0610', 'ready');
    const deps = makeDeps(proj, { rows: [live] });
    const seen: string[][] = [];
    deps.selectBatch = async (features, gens) => {
      seen.push(gens.map((g) => g.name));
      return { features: [...features] };
    };
    const result = await reconcileUatGenerations(proj, deps);
    expect(seen).toEqual([['uat/pan-live-0610']]);
    expect(result.action).toBe('idle');
    expect(deps.assembled).toEqual([]);
  });
});

describe('PAN-5966: merge train off', () => {
  it('invalidates a live generation whose member merged elsewhere, tears its stack down, and cleans up', async () => {
    const proj = freshProject();
    const name = 'uat/min-dune-1128-3';
    // PAN-1 merged by hand outside the batch: it left the ready set.
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [READY[1]!] });
    deps.mergedIssueIds = async () => new Set(['PAN-1']);

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('disabled');
    expect(result.invalidated).toEqual([name]);
    expect(deps.rows.get(name)).toMatchObject({ status: 'invalidated', statusReason: 'PAN-1 was merged on its own, outside the batch' });
    expect(deps.teardowns).toEqual([name]);
    expect(deps.cleanups).toHaveLength(1);
    expect(deps.assembled).toHaveLength(0);
  });

  it('invalidates superseded rows too when their members merged elsewhere', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, {
      enabled: false,
      rows: [gen(proj, 'uat/min-dune-1128-2', 'superseded'), gen(proj, 'uat/min-dune-1128-3', 'ready')],
      readySet: [],
    });
    deps.mergedIssueIds = async () => new Set(['PAN-1', 'PAN-2']);

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated.sort()).toEqual(['uat/min-dune-1128-2', 'uat/min-dune-1128-3']);
    expect(deps.assembled).toHaveLength(0);
  });

  it('never assembles while off, even when forced and nothing live answers the ready set', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { enabled: false, holdsForUat: true });

    const result = await reconcileUatGenerations(proj, deps, { force: true });

    expect(result.action).toBe('disabled');
    expect(deps.assembled).toHaveLength(0);
    expect(deps.cleanups).toHaveLength(1);
  });

  it('keeps a live generation whose members are all still ready and unchanged', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-0610';
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')] });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
  });

  it('does not consult per-PR ownership while off, so switching the train off voids no testable batch', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-0610';
    const mergesPerPr = vi.fn(() => true);
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], mergesPerPr });

    const result = await reconcileUatGenerations(proj, deps);

    expect(mergesPerPr).not.toHaveBeenCalled();
    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
  });

  it('does nothing when the ready set is unavailable (null), never invalidating', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-0610';
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: null });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('disabled');
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.cleanups).toHaveLength(0);
  });
});

describe('PAN-5966: train off invalidates only on positive evidence', () => {
  const name = 'uat/pan-otter-0610';

  it('keeps a batch whose member is merely not ready (mergeable unknown, CI rerunning): no invalidation, no teardown', async () => {
    const proj = freshProject();
    // PAN-1 dropped out of the ready set, but nothing says it merged, closed or moved.
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [READY[1]!] });
    deps.departureEvidence = async () => null;

    const result = await reconcileUatGenerations(proj, deps);

    expect(result).toMatchObject({ action: 'disabled', invalidated: [] });
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
  });

  it('keeps the batch with no departure-evidence reader at all', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [] });

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
  });

  it('keeps the batch when the evidence read fails', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [READY[1]!] });
    deps.departureEvidence = async () => { throw new Error('listing unreadable'); };

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
  });

  it('invalidates on positive evidence: the member PR closed', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [READY[1]!] });
    const asked: string[] = [];
    deps.departureEvidence = async (member) => { asked.push(member.issueId); return 'has no open PR or MR any more (closed or merged)'; };

    const result = await reconcileUatGenerations(proj, deps);

    expect(asked).toEqual(['PAN-1']);
    expect(result.invalidated).toEqual([name]);
    expect(deps.rows.get(name)!.statusReason).toBe('PAN-1 has no open PR or MR any more (closed or merged)');
    expect(deps.teardowns).toEqual([name]);
  });

  it('invalidates when a still-ready member branch moved, but not when its head is unreadable', async () => {
    const moved = freshProject();
    const movedDeps = makeDeps(moved, { enabled: false, rows: [gen(moved, name, 'ready')], headShas: { 'feature/pan-1': 'h1-new' } });
    expect((await reconcileUatGenerations(moved, movedDeps)).invalidated).toEqual([name]);
    expect(movedDeps.rows.get(name)!.statusReason).toBe('PAN-1 branch gained commits');

    const unreadable = freshProject();
    const unreadableDeps = makeDeps(unreadable, { enabled: false, rows: [gen(unreadable, name, 'ready')] });
    unreadableDeps.getBranchHeadSha = async () => { throw new Error('git fetch timed out'); };
    expect((await reconcileUatGenerations(unreadable, unreadableDeps)).invalidated).toEqual([]);
  });
});

describe('PAN-5966: a polyrepo anchor with one unreadable repo is not a moved head', () => {
  it('keeps the batch while off when the composite anchor has an @unknown segment, and invalidates on a real move', async () => {
    const name = 'uat/min-dune-1128-3';
    const polyGen = (proj: string) => gen(proj, name, 'ready', {
      members: [{ issueId: 'MIN-1142', title: 'One', branch: 'feature/min-1142', headSha: 'api@aaaaaaa fe@ccccccc', mergeOrder: 1 }],
    });
    const feature = { issueId: 'MIN-1142', title: 'One', branch: 'feature/min-1142' };

    const unreadable = freshProject();
    const keep = makeDeps(unreadable, { enabled: false, rows: [polyGen(unreadable)], readySet: [feature] });
    keep.getFeatureAnchor = async () => 'api@unknown fe@ccccccc';
    expect((await reconcileUatGenerations(unreadable, keep)).invalidated).toEqual([]);

    const moved = freshProject();
    const drop = makeDeps(moved, { enabled: false, rows: [polyGen(moved)], readySet: [feature] });
    drop.getFeatureAnchor = async () => 'api@ddddddd fe@ccccccc';
    expect((await reconcileUatGenerations(moved, drop)).invalidated).toEqual([name]);
  });
});

describe('PAN-5966: a generation a promote is merging is never touched', () => {
  it('does not stamp promoted when a promote begins during the containment read', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-0610';
    const deps = makeDeps(proj, { rows: [gen(proj, name, 'ready')] });
    let releasePromote: () => void = () => {};
    let promoteRunning: Promise<void> | undefined;
    deps.isGenerationContainedInMain = async () => {
      promoteRunning = withUatGenerationPromoting(name, () => new Promise<void>((resolve) => { releasePromote = resolve; }));
      return true;
    };

    await reconcileUatGenerations(proj, deps);
    releasePromote();
    await promoteRunning;

    expect(deps.rows.get(name)!.status).toBe('ready');
  });

  it('neither stamps nor invalidates it, train on or off', async () => {
    for (const enabled of [true, false]) {
      const proj = freshProject();
      const name = 'uat/pan-otter-0610';
      const deps = makeDeps(proj, { enabled, rows: [gen(proj, name, 'ready')], readySet: [], containedNames: [] });
      deps.mergedIssueIds = async () => new Set(['PAN-1']);

      const result = await withUatGenerationPromoting(name, () => reconcileUatGenerations(proj, deps));

      expect(result.invalidated).toEqual([]);
      expect(deps.rows.get(name)!.status).toBe('ready');
      expect(deps.teardowns).toEqual([]);
    }
  });
});

describe('PAN-5995: a partially promoted generation survives a restart mid-promote', () => {
  const name = 'uat/min-otter-1203';
  // A promote landed fe, then the dashboard restarted: fe carries promoted_at,
  // api does not, and the in-process promoting set is empty.
  const partialGen = (proj: string, status: UatGenerationStatus = 'ready') => gen(proj, name, status, {
    repos: [
      { repoKey: 'fe', repoPath: `${proj}/fe`, branch: name, baseSha: 'fe-base', targetBranch: 'main', worktreePath: `${proj}/workspaces/uat-x/fe`, mergeOrder: 0, promotedAt: '2026-06-10T11:30:00.000Z', mergeSha: 'fe-merge' },
      { repoKey: 'api', repoPath: `${proj}/api`, branch: name, baseSha: 'api-base', targetBranch: 'main', worktreePath: `${proj}/workspaces/uat-x/api`, mergeOrder: 1, promotedAt: null, mergeSha: null },
    ],
  });

  it('is neither invalidated nor torn down, train on or off, even with merge evidence for a member', async () => {
    for (const enabled of [true, false]) {
      const proj = freshProject();
      // PAN-1 left the ready set and its PR reads merged: without the guard both paths invalidate.
      const deps = makeDeps(proj, { enabled, rows: [partialGen(proj)], readySet: [READY[1]!] });
      deps.mergedIssueIds = async () => new Set(['PAN-1']);
      deps.departureEvidence = async () => 'has no open PR or MR any more (closed or merged)';

      const result = await reconcileUatGenerations(proj, deps);

      expect(result.invalidated).toEqual([]);
      expect(deps.rows.get(name)!.status).toBe('ready');
      expect(deps.teardowns).toEqual([]);
      expect(deps.logs).toContain(`[uat-reconciler] ${name}: partially promoted: resume promote`);
    }
  });

  it('holds assembly for the project, even when forced, and releases once the promote completes', async () => {
    const proj = freshProject();
    const other: ReadyFeature[] = [
      { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' },
      { issueId: 'PAN-4', title: 'Fourth', branch: 'feature/pan-4' },
    ];
    const deps = makeDeps(proj, { rows: [partialGen(proj)], readySet: other });

    for (const force of [false, true]) {
      const result = await reconcileUatGenerations(proj, deps, { force });
      expect(result.action).toBe('partially-promoted');
    }
    expect(deps.assembled).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);

    // The resumed promote finishes: the row reads promoted, and the hold lifts.
    deps.store.update(name, { status: 'promoted' });
    const after = await reconcileUatGenerations(proj, deps);
    expect(after.action).toBe('assembled');
    expect(deps.assembled).toEqual([other]);
  });

  it('does not stamp promoted when a promote stamped a repo during the containment read (CodeRabbit 4795343750)', async () => {
    const proj = freshProject();
    const plain = gen(proj, name, 'ready', { repos: partialGen(proj).repos!.map((r) => ({ ...r, promotedAt: null, mergeSha: null })) });
    const deps = makeDeps(proj, { rows: [plain], readySet: READY });
    deps.isGenerationContainedInMain = async () => {
      deps.rows.set(name, partialGen(proj)); // fe landed and was stamped while git answered
      return true;
    };

    await reconcileUatGenerations(proj, deps);

    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.logs).toContain(`[uat-reconciler] ${name}: partially promoted: resume promote`);
  });

  it('holds for a partially promoted batch the scan skipped because its promote is in flight (CodeRabbit 4795343754)', async () => {
    const proj = freshProject();
    const other: ReadyFeature[] = [
      { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' },
      { issueId: 'PAN-4', title: 'Fourth', branch: 'feature/pan-4' },
    ];
    const deps = makeDeps(proj, { rows: [partialGen(proj)], readySet: other });

    const result = await withUatGenerationPromoting(name, () => reconcileUatGenerations(proj, deps));

    expect(result.action).toBe('partially-promoted');
    expect(deps.assembled).toEqual([]);
  });

  it('holds when a repo is stamped during the batch-window read, the last await before assembly (CodeRabbit 4795343754)', async () => {
    const proj = freshProject();
    const plain = gen(proj, name, 'ready', { repos: partialGen(proj).repos!.map((r) => ({ ...r, promotedAt: null, mergeSha: null })) });
    const third: ReadyFeature = { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' };
    const deps = makeDeps(proj, { rows: [plain], readySet: [...READY, third], headShas: { 'feature/pan-3': 'h3' } });
    deps.selectBatch = async (batchReadySet) => {
      deps.rows.set(name, partialGen(proj)); // a promote of the live batch stamped fe meanwhile
      return { features: [...batchReadySet] };
    };

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.action).toBe('partially-promoted');
    expect(deps.assembled).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
  });

  it('releases the hold once the operator abandons it (invalidated): new batches assemble again', async () => {
    const proj = freshProject();
    const other: ReadyFeature[] = [
      { issueId: 'PAN-3', title: 'Third', branch: 'feature/pan-3' },
      { issueId: 'PAN-4', title: 'Fourth', branch: 'feature/pan-4' },
    ];
    const deps = makeDeps(proj, { rows: [partialGen(proj)], readySet: other });
    expect((await reconcileUatGenerations(proj, deps)).action).toBe('partially-promoted');

    deps.store.update(name, { status: 'invalidated', statusReason: 'abandoned by the operator while partially promoted' });
    const after = await reconcileUatGenerations(proj, deps);

    expect(after.action).toBe('assembled');
    expect(deps.assembled).toEqual([other]);
    // Its landed repo's stamp is left as the record.
    expect(deps.rows.get(name)!.repos![0]!.promotedAt).toBe('2026-06-10T11:30:00.000Z');
  });

  it('is not stamped promoted even when every repo is contained: the resumed promote finalizes it and runs post-merge', async () => {
    const proj = freshProject();
    const deps = makeDeps(proj, { rows: [partialGen(proj)], readySet: [], containedNames: [name] });

    await reconcileUatGenerations(proj, deps);

    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
  });

  it('re-reads the row before invalidating, so a stamp written during the reads keeps it', async () => {
    const proj = freshProject();
    const plain = gen(proj, name, 'ready', { repos: partialGen(proj).repos!.map((r) => ({ ...r, promotedAt: null, mergeSha: null })) });
    const deps = makeDeps(proj, { enabled: false, rows: [plain], readySet: [READY[1]!] });
    // A promote stamps fe while the departure read is in flight, then stops.
    deps.departureEvidence = async () => {
      deps.rows.set(name, partialGen(proj));
      return 'has no open PR or MR any more (closed or merged)';
    };

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
  });
});

describe('PAN-5995: train off checks the ready set before merge evidence', () => {
  it('keeps a batch whose member is ready now, even though an older PR on its reused branch merged', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-1203';
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')] });
    deps.mergedIssueIds = async () => new Set(['PAN-1']);

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([]);
    expect(deps.rows.get(name)!.status).toBe('ready');
    expect(deps.teardowns).toEqual([]);
  });

  it('still invalidates a member that merged and left the ready set', async () => {
    const proj = freshProject();
    const name = 'uat/pan-otter-1203';
    const deps = makeDeps(proj, { enabled: false, rows: [gen(proj, name, 'ready')], readySet: [READY[1]!] });
    deps.mergedIssueIds = async () => new Set(['PAN-1']);

    const result = await reconcileUatGenerations(proj, deps);

    expect(result.invalidated).toEqual([name]);
    expect(deps.rows.get(name)!.statusReason).toBe('PAN-1 was merged on its own, outside the batch');
  });
});
