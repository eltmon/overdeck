/**
 * Tests for polyrepo generation teardown (PAN-3093).
 *
 * A polyrepo generation's artifacts are spread across N member repos plus the
 * wrapper folder that holds their worktrees, none of which the monorepo cleanup
 * path can reach. These tests pin that every one of them is removed, and that a
 * partial failure leaves cleanedAt unset so the next patrol retries.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  cleanupBackoffMs,
  cleanupUatGenerations,
  type GenerationCleanupDeps,
  type GenerationStorePort,
} from '../../../../src/lib/cloister/uat-generation-engine.js';
import {
  ALREADY_GONE,
  buildPolyrepoCleanupGit,
  deleteLocalBranchOrGone,
  buildUatGenerationCleanupGit,
  isSafeResidueRepoKey,
  removeOrAlreadyGone,
  safeGenerationWorktreePath,
} from '../../../../src/lib/cloister/uat-generation-deps.js';
import type { UatGeneration, UatGenerationRepo } from '../../../../src/lib/overdeck/merge-sync.js';

const PROJECT_ROOT = '/tmp/myn';
const GEN_NAME = 'uat/min-otter-0727';
const GEN_FOLDER = `${PROJECT_ROOT}/workspaces/uat-min-otter-0727`;

function repoRow(repoKey: string, mergeOrder: number): UatGenerationRepo {
  return {
    repoKey,
    repoPath: `${PROJECT_ROOT}/${repoKey}`,
    branch: GEN_NAME,
    baseSha: `${repoKey}-base`,
    worktreePath: `${GEN_FOLDER}/${repoKey}`,
    mergeOrder,
    promotedAt: null,
  };
}

function generation(overrides: Partial<UatGeneration> = {}): UatGeneration {
  return {
    name: GEN_NAME,
    worktreePath: GEN_FOLDER,
    projectRoot: PROJECT_ROOT,
    baseSha: 'fe@aaa1111 api@bbb2222',
    status: 'promoted',
    repos: [repoRow('fe', 0), repoRow('api', 1)],
    members: [],
    heldOut: [],
    resolutions: [],
    stackStartedAt: '2026-07-27T10:00:00.000Z',
    cleanedAt: null,
    createdAt: '2026-07-27T00:00:00.000Z',
    updatedAt: '2026-07-27T00:00:00.000Z',
    ...overrides,
  };
}

function makeStore(rows: UatGeneration[]): GenerationStorePort & { patches: Array<[string, unknown]> } {
  const patches: Array<[string, unknown]> = [];
  const byName = new Map(rows.map((g) => [g.name, g]));
  return {
    patches,
    insert: () => {},
    update: (name, patch) => {
      patches.push([name, patch]);
      const existing = byName.get(name);
      if (existing) byName.set(name, { ...existing, ...patch } as UatGeneration);
    },
    listNames: () => [...byName.keys()],
    listChain: (_projectRoot, statuses) =>
      [...byName.values()].filter((g) => !statuses || statuses.includes(g.status)),
  };
}

interface Recorder {
  repoArtifacts: string[];
  residue: string[];
  stacks: string[];
  monoWorktrees: string[];
  monoBranches: string[];
  logs: string[];
}

function makeDeps(
  store: GenerationStorePort,
  recorder: Recorder,
  overrides: Partial<GenerationCleanupDeps> = {},
): GenerationCleanupDeps {
  return {
    store,
    removeWorktree: async (path) => { recorder.monoWorktrees.push(path); },
    deleteBranch: async (branch) => { recorder.monoBranches.push(branch); },
    removeRepoArtifacts: async (repo) => { recorder.repoArtifacts.push(`${repo.repoKey}:${repo.worktreePath}:${repo.branch}`); },
    removeGenerationResidue: async (gen) => { recorder.residue.push(gen.worktreePath); },
    teardownStack: async (gen) => { recorder.stacks.push(gen.name); },
    log: (msg) => recorder.logs.push(msg),
    ...overrides,
  };
}

function recorder(): Recorder {
  return { repoArtifacts: [], residue: [], stacks: [], monoWorktrees: [], monoBranches: [], logs: [] };
}

describe('polyrepo generation cleanup', () => {
  it('removes every per-repo worktree and branch, the stack, and the wrapper folder, then sets cleanedAt', async () => {
    const store = makeStore([generation()]);
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec));

    expect(rec.repoArtifacts).toEqual([
      `fe:${GEN_FOLDER}/fe:${GEN_NAME}`,
      `api:${GEN_FOLDER}/api:${GEN_NAME}`,
    ]);
    expect(rec.residue).toEqual([GEN_FOLDER]);
    expect(rec.stacks).toEqual([GEN_NAME]);

    const patch = store.patches.find(([name]) => name === GEN_NAME)?.[1] as { cleanedAt?: string };
    expect(patch.cleanedAt).toBeTruthy();
  });

  it('never uses the monorepo worktree/branch hooks for a polyrepo generation', async () => {
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(makeStore([generation()]), rec));

    expect(rec.monoWorktrees).toEqual([]);
    expect(rec.monoBranches).toEqual([]);
  });

  it('leaves cleanedAt unset and logs when one repo fails to clean', async () => {
    const store = makeStore([generation()]);
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, {
      removeRepoArtifacts: async (repo) => {
        if (repo.repoKey === 'api') throw new Error('branch -D refused');
        rec.repoArtifacts.push(repo.repoKey);
      },
    }));

    // PAN-5995: only the backoff is recorded; cleanedAt stays unset.
    expect(store.patches.map(([, patch]) => Object.keys(patch as object).sort())).toEqual([['cleanupAttempts', 'cleanupNextAttemptAt']]);
    expect(rec.logs.join('\n')).toContain('api artifact removal failed');
    expect(rec.logs.join('\n')).toContain('branch -D refused');
  });

  it('still attempts the remaining repos after one fails, so nothing is stranded', async () => {
    const rec = recorder();
    const attempted: string[] = [];

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(makeStore([generation()]), rec, {
      removeRepoArtifacts: async (repo) => {
        attempted.push(repo.repoKey);
        if (repo.repoKey === 'fe') throw new Error('boom');
      },
    }));

    expect(attempted).toEqual(['fe', 'api']);
  });

  it('leaves cleanedAt unset when the wrapper folder cannot be removed', async () => {
    const store = makeStore([generation()]);
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, {
      removeGenerationResidue: async () => { throw new Error('EBUSY'); },
    }));

    // PAN-5995: only the backoff is recorded; cleanedAt stays unset.
    expect(store.patches.map(([, patch]) => Object.keys(patch as object).sort())).toEqual([['cleanupAttempts', 'cleanupNextAttemptAt']]);
    expect(rec.logs.join('\n')).toContain('generation folder removal failed');
  });

  it('PAN-5966: flips a superseded generation to invalidated after per-repo cleanup, once its grace period passed with no stack', async () => {
    const store = makeStore([generation({ status: 'superseded', stackStartedAt: null })]);
    const rec = recorder();

    // updatedAt (the supersede write) is 2026-07-27T00:00Z; two days later it is reapable.
    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, { now: () => Date.parse('2026-07-29T00:00:00.000Z') }));

    expect(rec.repoArtifacts).toHaveLength(2);
    const patch = store.patches.find(([name]) => name === GEN_NAME)?.[1] as { status?: string; cleanedAt?: string };
    expect(patch.status).toBe('invalidated');
    expect(patch.cleanedAt).toBeTruthy();
  });

  it('PAN-5966: never touches a ready polyrepo generation', async () => {
    const store = makeStore([generation({ status: 'ready' })]);
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec));

    expect(rec.repoArtifacts).toEqual([]);
    expect(store.patches).toEqual([]);
  });

  it('skips generations already marked cleaned', async () => {
    const rec = recorder();

    await cleanupUatGenerations(
      PROJECT_ROOT,
      makeDeps(makeStore([generation({ cleanedAt: '2026-07-27T11:00:00.000Z' })]), rec),
    );

    expect(rec.repoArtifacts).toEqual([]);
  });
});

describe('monorepo cleanup is unaffected', () => {
  it('uses the single worktree/branch hooks when no per-repo hook is injected', async () => {
    const store = makeStore([generation({
      // What a monorepo generation reads back as: one synthesized repo entry.
      repos: [{
        repoKey: 'overdeck',
        repoPath: PROJECT_ROOT,
        branch: GEN_NAME,
        baseSha: 'abc123',
        worktreePath: GEN_FOLDER,
        mergeOrder: 0,
        promotedAt: null,
      }],
    })]);
    const rec = recorder();
    const deps = makeDeps(store, rec);
    // Drop the polyrepo hooks — this is the monorepo wiring.
    delete (deps as { removeRepoArtifacts?: unknown }).removeRepoArtifacts;
    delete (deps as { removeGenerationResidue?: unknown }).removeGenerationResidue;

    await cleanupUatGenerations(PROJECT_ROOT, deps);

    expect(rec.monoWorktrees).toEqual([GEN_FOLDER]);
    expect(rec.monoBranches).toEqual([GEN_NAME]);
    expect(rec.repoArtifacts).toEqual([]);
    const patch = store.patches.find(([name]) => name === GEN_NAME)?.[1] as { cleanedAt?: string };
    expect(patch.cleanedAt).toBeTruthy();
  });
});

describe('PAN-5966: cleanup git never touches a feature branch or workspace', () => {
  // Every case below is refused by a guard before any git command runs.
  it('refuses to delete a feature/* branch (monorepo)', async () => {
    const git = buildUatGenerationCleanupGit(PROJECT_ROOT);
    await expect(git.deleteBranch('feature/min-1142')).rejects.toThrow('unsafe uat branch name');
  });

  it('refuses to remove a feature-* workspace (monorepo)', async () => {
    const git = buildUatGenerationCleanupGit(PROJECT_ROOT);
    await expect(git.removeWorktree(`${PROJECT_ROOT}/workspaces/feature-min-1142`)).rejects.toThrow('not a uat-* generation folder');
  });

  it('refuses a feature branch or feature workspace in a polyrepo member repo', async () => {
    const git = buildPolyrepoCleanupGit([{ repoKey: 'fe', repoPath: `${PROJECT_ROOT}/fe`, required: true } as never], PROJECT_ROOT);
    await expect(git.removeRepoArtifacts({
      repoKey: 'fe', repoPath: `${PROJECT_ROOT}/fe`, branch: 'uat/min-otter-0727', worktreePath: `${PROJECT_ROOT}/workspaces/feature-min-1142/fe`,
    })).rejects.toThrow('not a uat-* generation folder');
    await expect(git.removeGenerationResidue({ name: 'uat/min-otter-0727', worktreePath: `${PROJECT_ROOT}/workspaces/feature-min-1142` }, ['fe']))
      .rejects.toThrow('not a uat-* generation folder');
  });

  it('accepts only uat-* generation folders under workspaces/', () => {
    expect(safeGenerationWorktreePath(PROJECT_ROOT, GEN_FOLDER)).toBe(GEN_FOLDER);
    expect(safeGenerationWorktreePath(PROJECT_ROOT, `${GEN_FOLDER}/fe`)).toBe(`${GEN_FOLDER}/fe`);
    expect(() => safeGenerationWorktreePath(PROJECT_ROOT, `${PROJECT_ROOT}/workspaces/feature-min-1142`)).toThrow();
    expect(() => safeGenerationWorktreePath(PROJECT_ROOT, `${PROJECT_ROOT}/workspaces`)).toThrow();
    expect(() => safeGenerationWorktreePath(PROJECT_ROOT, `${PROJECT_ROOT}/fe`)).toThrow();
  });
});

describe('PAN-5966: a cleanup git step fails unless git says the target is already gone', () => {
  const gone = /remote ref does not exist/i;
  const failing = (fields: Record<string, unknown>) => async () => { throw Object.assign(new Error('Command failed'), fields); };

  it('succeeds when git succeeds', async () => {
    await expect(removeOrAlreadyGone(['push', 'origin', '--delete', 'uat/x-1'], '/repo', gone, async () => ({}))).resolves.toBeUndefined();
  });

  it('succeeds when the remote branch is already gone', async () => {
    const run = failing({ stderr: "error: unable to delete 'uat/x-1': remote ref does not exist\n" });
    await expect(removeOrAlreadyGone(['push', 'origin', '--delete', 'uat/x-1'], '/repo', gone, run)).resolves.toBeUndefined();
  });

  it('rejects a refused or unauthorized push, naming git\'s reason', async () => {
    const run = failing({ stderr: 'remote: Permission to eltmon/myn.git denied.\nfatal: unable to access' });
    await expect(removeOrAlreadyGone(['push', 'origin', '--delete', 'uat/x-1'], '/repo', gone, run))
      .rejects.toThrow('git push origin --delete uat/x-1 failed: fatal: unable to access');
  });

  it('rejects a timeout kill even if stderr happens to match', async () => {
    const run = failing({ killed: true, stderr: 'remote ref does not exist' });
    await expect(removeOrAlreadyGone(['push', 'origin', '--delete', 'uat/x-1'], '/repo', gone, run)).rejects.toThrow('timed out');
  });
});

describe('PAN-5995: cleanup never reaps a partially promoted generation, even after a restart', () => {
  it('leaves every worktree, branch and the stack alone when a repo carries promoted_at and the in-process set is empty', async () => {
    for (const status of ['superseded', 'failed'] as const) {
      // Restart mid-promote: fe landed and was stamped, api was not. Nothing marks
      // the generation as promoting any more; only the durable stamp remains.
      const gen = generation({
        status,
        stackStartedAt: null,
        updatedAt: '2026-07-01T00:00:00.000Z',
        repos: [{ ...repoRow('fe', 0), promotedAt: '2026-07-27T10:00:00.000Z', mergeSha: 'fe-merge' }, repoRow('api', 1)],
      });
      const store = makeStore([gen]);
      const rec = recorder();

      await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, { now: () => Date.parse('2026-07-28T00:00:00.000Z') }));

      expect(rec.repoArtifacts).toEqual([]);
      expect(rec.residue).toEqual([]);
      expect(rec.stacks).toEqual([]);
      expect(rec.monoBranches).toEqual([]);
      expect(store.patches).toEqual([]);
    }
  });
});

describe('PAN-5995: an abandoned partially promoted generation is reaped like any voided one', () => {
  it('removes its uat branches and worktrees, keeps the landed repos\' stamps, and writes only cleanedAt', async () => {
    // `pan merge void --abandon-partial` left it invalidated with fe's stamp in place.
    const gen = generation({
      status: 'invalidated',
      stackStartedAt: null,
      statusReason: 'abandoned by the operator while partially promoted (landed: fe@fe-merge; not landed: api): api MR closed',
      repos: [{ ...repoRow('fe', 0), promotedAt: '2026-07-27T10:00:00.000Z', mergeSha: 'fe-merge' }, repoRow('api', 1)],
    });
    const store = makeStore([gen]);
    const rec = recorder();

    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec));

    expect(rec.repoArtifacts.map((a) => a.split(':')[0])).toEqual(['fe', 'api']);
    expect(rec.residue).toEqual([GEN_FOLDER]);
    expect(store.patches).toHaveLength(1);
    expect(Object.keys(store.patches[0]![1] as object)).toEqual(['cleanedAt']);
  });
});

describe('PAN-5995: a failed cleanup backs off exponentially per generation', () => {
  const T0 = Date.parse('2026-07-28T00:00:00.000Z');

  it('doubles from 1 minute and caps at 1 hour', () => {
    expect([1, 2, 3, 4, 6, 7, 8, 50].map(cleanupBackoffMs)).toEqual([
      60_000, 120_000, 240_000, 480_000, 1_920_000, 3_600_000, 3_600_000, 3_600_000,
    ]);
  });

  it('records the attempt and next time on failure, skips until then, and clears both on success', async () => {
    const store = makeStore([generation({ stackStartedAt: null })]);
    const rec = recorder();
    let fail = true;
    let clock = T0;
    const deps = makeDeps(store, rec, {
      now: () => clock,
      removeRepoArtifacts: async (repo) => {
        rec.repoArtifacts.push(repo.repoKey);
        if (fail) throw new Error('remote unreachable');
      },
    });

    await cleanupUatGenerations(PROJECT_ROOT, deps);
    expect(store.patches).toEqual([[GEN_NAME, { cleanupAttempts: 1, cleanupNextAttemptAt: new Date(T0 + 60_000).toISOString() }]]);

    // Inside the backoff window: not attempted at all.
    rec.repoArtifacts.length = 0;
    clock = T0 + 59_000;
    await cleanupUatGenerations(PROJECT_ROOT, deps);
    expect(rec.repoArtifacts).toEqual([]);
    expect(store.patches).toHaveLength(1);

    // Past it: attempted, fails again, and waits twice as long.
    clock = T0 + 60_000;
    await cleanupUatGenerations(PROJECT_ROOT, deps);
    expect(rec.repoArtifacts).toEqual(['fe', 'api']);
    expect(store.patches[1]).toEqual([GEN_NAME, { cleanupAttempts: 2, cleanupNextAttemptAt: new Date(T0 + 60_000 + 120_000).toISOString() }]);

    // Success clears the backoff with the cleanedAt write.
    fail = false;
    clock = T0 + 180_000;
    await cleanupUatGenerations(PROJECT_ROOT, deps);
    const last = store.patches[store.patches.length - 1]!;
    expect(last[1]).toMatchObject({ cleanupAttempts: null, cleanupNextAttemptAt: null });
    expect((last[1] as { cleanedAt?: string }).cleanedAt).toBeTruthy();
  });

  it('measures the backoff from when the attempt failed, not from the start of the tick', async () => {
    const store = makeStore([generation({ stackStartedAt: null })]);
    const rec = recorder();
    let clock = T0;
    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, {
      now: () => clock,
      removeRepoArtifacts: async () => {
        clock += 90_000; // a slow failure
        throw new Error('remote unreachable');
      },
    }));
    // The tick started at T0; the last failure was at T0 + 180 s.
    expect(store.patches).toEqual([[GEN_NAME, { cleanupAttempts: 1, cleanupNextAttemptAt: new Date(T0 + 180_000 + 60_000).toISOString() }]]);
  });

  it('also backs off when the stack teardown fails', async () => {
    const store = makeStore([generation()]);
    const rec = recorder();
    await cleanupUatGenerations(PROJECT_ROOT, makeDeps(store, rec, {
      now: () => T0,
      teardownStack: async () => { throw new Error('compose down hung'); },
    }));
    expect(rec.repoArtifacts).toEqual([]);
    expect(store.patches).toEqual([[GEN_NAME, { cleanupAttempts: 1, cleanupNextAttemptAt: new Date(T0 + 60_000).toISOString() }]]);
  });
});

describe('PAN-5995: worktree removal treats only git\'s exact "not a working tree" line as already gone', () => {
  const failing = (stderr: string) => async () => { throw Object.assign(new Error('Command failed'), { stderr }); };
  const args = ['worktree', 'remove', '--force', `${GEN_FOLDER}/fe`];

  it('matches git\'s LC_ALL=C message', async () => {
    const run = failing(`fatal: '${GEN_FOLDER}/fe' is not a working tree\n`);
    await expect(removeOrAlreadyGone(args, '/repo', ALREADY_GONE.worktree, run)).resolves.toBeUndefined();
  });

  it('rejects other failures that merely mention a missing file or path', async () => {
    for (const stderr of [
      "error: failed to delete '/x/.git/worktrees/fe': No such file or directory",
      "fatal: validation failed, cannot remove working tree: '/x/fe' does not exist",
      'fatal: cannot change to /x: No such file or directory',
    ]) {
      await expect(removeOrAlreadyGone(args, '/repo', ALREADY_GONE.worktree, failing(stderr))).rejects.toThrow('failed');
    }
  });
});

describe('PAN-5995: the residue sweep refuses repo keys that could leave the generation folder', () => {
  it('accepts plain keys and rejects separators and dot-dot', () => {
    for (const key of ['fe', 'api', 'my-repo', 'repo.v2']) expect(isSafeResidueRepoKey(key)).toBe(true);
    for (const key of ['', '../uat-other', 'a/b', 'a\\b', '..', 'x..y']) expect(isSafeResidueRepoKey(key)).toBe(false);
  });

  it('refuses the whole sweep before any git call when a configured key is unsafe', async () => {
    const git = buildPolyrepoCleanupGit([
      { repoKey: '../uat-other', repoPath: `${PROJECT_ROOT}/other`, required: true } as never,
    ], PROJECT_ROOT);
    await expect(git.removeGenerationResidue({ name: GEN_NAME, worktreePath: GEN_FOLDER }, []))
      .rejects.toThrow('unsafe repo key');
  });
});

describe('PAN-6734: a generation branch is deleted without git branch -D', () => {
  it('treats a deleted or absent branch as done', async () => {
    for (const outcome of ['deleted', 'absent'] as const) {
      const remove = vi.fn(async () => outcome);
      await expect(deleteLocalBranchOrGone('/repo', 'uat/x-1', remove)).resolves.toBeUndefined();
      expect(remove).toHaveBeenCalledWith('/repo', 'uat/x-1', { force: true });
    }
  });

  it('rejects while a worktree has the branch checked out, so the next tick retries', async () => {
    await expect(deleteLocalBranchOrGone('/repo', 'uat/x-1', async () => 'checked-out')).rejects.toThrow('checked out');
  });

  it('rejects when the deletion itself fails', async () => {
    await expect(deleteLocalBranchOrGone('/repo', 'uat/x-1', async () => { throw new Error('cannot lock ref'); }))
      .rejects.toThrow('cannot lock ref');
  });
});
