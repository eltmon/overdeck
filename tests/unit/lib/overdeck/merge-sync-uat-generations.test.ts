/**
 * Tests for merge-sync.ts UAT generation functions (PAN-1938).
 *
 * Ports the existing uat-generations-db.test.ts logic onto overdeck.db via
 * setupOverdeckTestDb / teardownOverdeckTestDb. Asserts round-trip correctness
 * including ISO timestamp serialization of integer-stored timestamps.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../helpers/overdeck-test-db.js';

import {
  insertUatGeneration,
  getUatGeneration,
  listUatGenerations,
  listUatGenerationNames,
  listUatGenerationsWithStacks,
  updateUatGeneration,
  setUatGenerationStackStartedAt,
  type UatGeneration,
} from '../../../../src/lib/overdeck/merge-sync.js';

let odb: OverdeckTestDb;

beforeEach(() => { odb = setupOverdeckTestDb(); });
afterEach(()  => { teardownOverdeckTestDb(odb); });

// ── seed an issue row (FK required by uat_generation_members) ─────────────────
function seedIssue(db: ReturnType<typeof odb.raw>, id: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)",
  ).run(id, Date.now());
}

// ── helpers ───────────────────────────────────────────────────────────────────

let seq = 0;

function makeGeneration(
  overrides: Partial<UatGeneration> = {},
): Omit<UatGeneration, 'createdAt' | 'updatedAt'> & { createdAt?: string } {
  seq += 1;
  return {
    name: `uat/test-gen-${seq}-0610`,
    worktreePath: `/tmp/workspaces/uat-test-gen-${seq}-0610`,
    projectRoot: '/tmp/project',
    baseSha: 'abc123',
    status: 'assembling',
    members: [
      { issueId: 'PAN-1', title: 'First feature', branch: 'feature/pan-1', headSha: 'aaa111', mergeOrder: 1 },
      { issueId: 'PAN-2', title: 'Second feature', branch: 'feature/pan-2', headSha: 'bbb222', mergeOrder: 2, pr: 42, prUrl: 'https://github.com/o/r/pull/42' },
    ],
    heldOut: [],
    resolutions: [],
    stackStartedAt: null,
    ...overrides,
  };
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('insert + get round-trip', () => {
  it('round-trips members, heldOut, and resolutions across separate tables', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    seedIssue(db, 'PAN-3');

    const gen = makeGeneration({
      heldOut: [{ issueId: 'PAN-3', reason: 'conflict with PAN-1 could not be resolved' }],
      resolutions: [{ issueIds: ['PAN-2', 'PAN-1'], files: ['src/a.ts'], commitSha: 'ccc333' }],
    });
    insertUatGeneration(gen);

    const loaded = getUatGeneration(gen.name);
    expect(loaded).not.toBeNull();
    expect(loaded!.members).toHaveLength(2);
    expect(loaded!.members[1]).toMatchObject({ issueId: 'PAN-2', pr: 42, mergeOrder: 2 });
    expect(loaded!.heldOut).toEqual([{ issueId: 'PAN-3', reason: 'conflict with PAN-1 could not be resolved' }]);
    // PAN-3166: a resolution written without a kind reads back as 'conflict',
    // the only kind that existed before the union lint.
    expect(loaded!.resolutions).toEqual([
      { issueIds: ['PAN-2', 'PAN-1'], files: ['src/a.ts'], commitSha: 'ccc333', kind: 'conflict' },
    ]);
    expect(loaded!.baseSha).toBe('abc123');
    expect(loaded!.status).toBe('assembling');
    expect(loaded!.stackStartedAt).toBeNull();
    expect(loaded!.cleanedAt).toBeNull();
  });

  it('serializes ISO timestamps correctly (not raw epoch integers)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration({ createdAt: '2026-06-10T12:00:00.000Z' });
    insertUatGeneration(gen);

    const loaded = getUatGeneration(gen.name)!;
    // createdAt must round-trip as ISO string, not as a raw number
    expect(loaded.createdAt).toBe('2026-06-10T12:00:00.000Z');
    expect(typeof loaded.updatedAt).toBe('string');
    expect(loaded.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('returns null for an unknown name', () => {
    expect(getUatGeneration('uat/nope-0101')).toBeNull();
  });

  it('resets an existing deterministic daily generation on insert', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    seedIssue(db, 'PAN-3');

    const first = makeGeneration({
      name: 'uat/pan-otter-0610',
      status: 'ready',
      heldOut: [{ issueId: 'PAN-3', reason: 'old conflict' }],
      resolutions: [{ issueIds: ['PAN-2', 'PAN-1'], files: ['old.ts'], commitSha: 'old-sha' }],
    });
    insertUatGeneration(first);

    const replacement = makeGeneration({
      name: 'uat/pan-otter-0610',
      baseSha: 'new-main',
      status: 'assembling',
      members: [],
      heldOut: [],
      resolutions: [],
      createdAt: '2026-06-10T03:00:00.000Z',
    });
    insertUatGeneration(replacement);

    const loaded = getUatGeneration('uat/pan-otter-0610')!;
    expect(loaded.baseSha).toBe('new-main');
    expect(loaded.status).toBe('assembling');
    expect(loaded.members).toEqual([]);
    expect(loaded.heldOut).toEqual([]);
    expect(loaded.resolutions).toEqual([]);
    expect(loaded.createdAt).toBe('2026-06-10T03:00:00.000Z');
  });
});

describe('listUatGenerations', () => {
  it('orders newest first by created_at', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    insertUatGeneration(makeGeneration({ name: 'uat/older-0610', createdAt: '2026-06-10T01:00:00.000Z' }));
    insertUatGeneration(makeGeneration({ name: 'uat/newer-0610', createdAt: '2026-06-10T02:00:00.000Z' }));

    const chain = listUatGenerations();
    expect(chain.map((g) => g.name)).toEqual(['uat/newer-0610', 'uat/older-0610']);
  });

  it('filters by status and projectRoot', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    insertUatGeneration(makeGeneration({ name: 'uat/a-0610', status: 'ready' }));
    insertUatGeneration(makeGeneration({ name: 'uat/b-0610', status: 'invalidated' }));
    insertUatGeneration(makeGeneration({ name: 'uat/c-0610', status: 'ready', projectRoot: '/tmp/other' }));

    const ready = listUatGenerations({ statuses: ['ready'], projectRoot: '/tmp/project' });
    expect(ready.map((g) => g.name)).toEqual(['uat/a-0610']);

    const live = listUatGenerations({ statuses: ['ready', 'invalidated'] });
    expect(live).toHaveLength(3);
  });

  it('lists existing generation names', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    insertUatGeneration(makeGeneration({ name: 'uat/x-0610' }));
    insertUatGeneration(makeGeneration({ name: 'uat/y-0610' }));
    expect(listUatGenerationNames().sort()).toEqual(['uat/x-0610', 'uat/y-0610']);
  });
});

describe('status transitions', () => {
  it('flips status and bumps updated_at', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration();
    insertUatGeneration(gen);

    updateUatGeneration(gen.name, { status: 'ready' });
    expect(getUatGeneration(gen.name)!.status).toBe('ready');

    updateUatGeneration(gen.name, { status: 'superseded' });
    expect(getUatGeneration(gen.name)!.status).toBe('superseded');

    updateUatGeneration(gen.name, { status: 'promoted' });
    expect(getUatGeneration(gen.name)!.status).toBe('promoted');
  });

  it('throws for an unknown generation', () => {
    expect(() => updateUatGeneration('uat/ghost-0101', { status: 'ready' })).toThrow();
  });
});

describe('updateUatGeneration patch', () => {
  it('patches members/heldOut/resolutions/status in one call', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    seedIssue(db, 'PAN-9');

    const gen = makeGeneration();
    insertUatGeneration(gen);

    updateUatGeneration(gen.name, {
      status: 'ready',
      heldOut: [{ issueId: 'PAN-9', branch: 'feature/pan-9', headSha: 'hhh999', reason: 'agent timeout' }],
      resolutions: [{ issueIds: ['PAN-2', 'PAN-1'], files: ['x.ts', 'y.ts'], commitSha: 'ddd444' }],
      cleanedAt: '2026-06-10T03:00:00.000Z',
    });

    const loaded = getUatGeneration(gen.name)!;
    expect(loaded.status).toBe('ready');
    expect(loaded.heldOut).toEqual([{ issueId: 'PAN-9', branch: 'feature/pan-9', headSha: 'hhh999', reason: 'agent timeout' }]);
    expect(loaded.resolutions[0]!.files).toEqual(['x.ts', 'y.ts']);
    expect(loaded.cleanedAt).toBe('2026-06-10T03:00:00.000Z');
    // untouched fields preserved
    expect(loaded.members).toHaveLength(2);
    expect(loaded.baseSha).toBe('abc123');
  });

  it('keeps a failed row\'s updated_at when cleanup later stamps cleanedAt (PAN-4598)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration();
    insertUatGeneration(gen);
    updateUatGeneration(gen.name, { status: 'failed' });
    const failedAtMs = Date.parse('2026-09-20T18:20:00.000Z');
    db.prepare('UPDATE uat_generations SET updated_at = ? WHERE name = ?').run(failedAtMs, gen.name);

    updateUatGeneration(gen.name, { cleanedAt: '2026-09-20T19:14:24.000Z' });
    const cleaned = getUatGeneration(gen.name)!;
    expect(cleaned.cleanedAt).toBe('2026-09-20T19:14:24.000Z');
    expect(cleaned.updatedAt).toBe('2026-09-20T18:20:00.000Z');

    // A lifecycle change that also stamps cleanedAt (cleanup trimming a ready row) still bumps it.
    updateUatGeneration(gen.name, { status: 'invalidated', cleanedAt: '2026-09-20T19:15:00.000Z' });
    expect(Date.parse(getUatGeneration(gen.name)!.updatedAt)).toBeGreaterThan(failedAtMs);
  });

  it('round-trips the cleanup backoff and never moves updated_at for it (PAN-5995)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration();
    insertUatGeneration(gen);
    updateUatGeneration(gen.name, { status: 'superseded' });
    const supersededAtMs = Date.parse('2026-09-20T18:20:00.000Z');
    db.prepare('UPDATE uat_generations SET updated_at = ? WHERE name = ?').run(supersededAtMs, gen.name);
    expect(getUatGeneration(gen.name)).toMatchObject({ cleanupAttempts: null, cleanupNextAttemptAt: null });

    // A failed cleanup must not restart the superseded grace period.
    updateUatGeneration(gen.name, { cleanupAttempts: 2, cleanupNextAttemptAt: '2026-09-20T19:16:00.000Z' });
    expect(getUatGeneration(gen.name)).toMatchObject({
      cleanupAttempts: 2,
      cleanupNextAttemptAt: '2026-09-20T19:16:00.000Z',
      updatedAt: '2026-09-20T18:20:00.000Z',
    });

    updateUatGeneration(gen.name, { cleanedAt: '2026-09-20T19:20:00.000Z', cleanupAttempts: null, cleanupNextAttemptAt: null });
    expect(getUatGeneration(gen.name)).toMatchObject({
      cleanupAttempts: null,
      cleanupNextAttemptAt: null,
      updatedAt: '2026-09-20T18:20:00.000Z',
    });
  });

  it('writes and reads back voidedBy; a fresh row reads null (PAN-5364)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration();
    insertUatGeneration(gen);
    expect(getUatGeneration(gen.name)!.voidedBy).toBeNull();

    updateUatGeneration(gen.name, { status: 'invalidated', voidedBy: 'uat/x-1' });
    const loaded = getUatGeneration(gen.name)!;
    expect(loaded.status).toBe('invalidated');
    expect(loaded.voidedBy).toBe('uat/x-1');
  });

  it('is a no-op with an empty patch', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const gen = makeGeneration();
    insertUatGeneration(gen);
    expect(() => updateUatGeneration(gen.name, {})).not.toThrow();
  });
});

describe('stack state', () => {
  it('sets and clears stack_started_at, and lists running stacks oldest first', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');

    const a = makeGeneration({ name: 'uat/stack-a-0610' });
    const b = makeGeneration({ name: 'uat/stack-b-0610' });
    insertUatGeneration(a);
    insertUatGeneration(b);

    setUatGenerationStackStartedAt(a.name, '2026-06-10T02:00:00.000Z');
    setUatGenerationStackStartedAt(b.name, '2026-06-10T01:00:00.000Z');

    const running = listUatGenerationsWithStacks();
    expect(running.map((g) => g.name)).toEqual(['uat/stack-b-0610', 'uat/stack-a-0610']);

    // Verify stackStartedAt round-trips as ISO string
    expect(running[0]!.stackStartedAt).toBe('2026-06-10T01:00:00.000Z');

    setUatGenerationStackStartedAt(b.name, null);
    expect(listUatGenerationsWithStacks().map((g) => g.name)).toEqual(['uat/stack-a-0610']);
  });
});
