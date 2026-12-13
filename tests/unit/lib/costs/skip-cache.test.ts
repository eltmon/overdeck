import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type FileReconcileState,
  loadAllFileReconcileStates,
  lookupFileReconcileState,
  lookupSkipVerdict,
  recordFileReconcileState,
  recordFileReconcileStates,
  recordSkipVerdict,
  resolveIncrementalOffset,
  type SkipVerdict,
} from '../../../../src/lib/costs/skip-cache.js';
import {
  closeOverdeckDatabase,
  getOverdeckDatabase,
} from '../../../../src/lib/overdeck/infra.js';

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-3743-skip-cache-'));
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('cost reconcile skip cache', () => {
  it('creates the file-state table with the expected columns', () => {
    const columns = getOverdeckDatabase()
      .prepare('PRAGMA table_info(cost_reconcile_file_state)')
      .all() as Array<{ name: string }>;

    expect(columns.map(({ name }) => name)).toEqual(['path', 'mtime_ms', 'size', 'verdict', 'inode', 'byte_offset', 'prefix_hash']);
  });

  it('returns a recorded verdict for an exact file stat match', () => {
    recordSkipVerdict('/sessions/a.jsonl', 1_000, 200, 'no-usage');

    expect(lookupSkipVerdict('/sessions/a.jsonl', 1_000, 200)).toBe('no-usage');
  });

  it('returns null when the file mtime changes', () => {
    recordSkipVerdict('/sessions/a.jsonl', 1_000, 200, 'imported');

    expect(lookupSkipVerdict('/sessions/a.jsonl', 1_001, 200)).toBeNull();
  });

  it('returns null when the file size changes', () => {
    recordSkipVerdict('/sessions/a.jsonl', 1_000, 200, 'unknown-model');

    expect(lookupSkipVerdict('/sessions/a.jsonl', 1_000, 201)).toBeNull();
  });

  it('returns null for an unknown path', () => {
    expect(lookupSkipVerdict('/sessions/missing.jsonl', 1_000, 200)).toBeNull();
  });

  it('only admits terminal verdicts at the type boundary', () => {
    const verdicts = [
      'imported',
      'no-usage',
      'unknown-model',
      'unpriced-model',
    ] satisfies SkipVerdict[];

    expect(verdicts).toHaveLength(4);
    // @ts-expect-error Error outcomes must be retried and cannot be cached.
    const errorVerdict: SkipVerdict = 'error';
    // @ts-expect-error Unreadable files must be retried and cannot be cached.
    const unreadableVerdict: SkipVerdict = 'unreadable';
    expect([errorVerdict, unreadableVerdict]).toEqual(['error', 'unreadable']);
  });

  it('runs the cursor column top-ups twice without logging a failure', () => {
    getOverdeckDatabase();
    closeOverdeckDatabase();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const columns = getOverdeckDatabase()
        .prepare('PRAGMA table_info(cost_reconcile_file_state)')
        .all() as Array<{ name: string }>;

      expect(columns.map(({ name }) => name)).toEqual(['path', 'mtime_ms', 'size', 'verdict', 'inode', 'byte_offset', 'prefix_hash']);
      const topUpFailures = errorSpy.mock.calls.filter(([message]) =>
        String(message).includes('cost_reconcile_file_state'));
      expect(topUpFailures).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('records and reads back inode and byte_offset', () => {
    recordFileReconcileState({
      path: '/sessions/a.jsonl',
      mtimeMs: 1_000,
      size: 200,
      verdict: 'imported',
      inode: 7,
      byteOffset: 120,
      prefixHash: 'abc123',
    });

    expect(lookupFileReconcileState('/sessions/a.jsonl')).toEqual({
      path: '/sessions/a.jsonl',
      mtimeMs: 1_000,
      size: 200,
      verdict: 'imported',
      inode: 7,
      byteOffset: 120,
      prefixHash: 'abc123',
    });
    expect(lookupFileReconcileState('/sessions/missing.jsonl')).toBeNull();
  });

  it('recordSkipVerdict clears a stored cursor', () => {
    recordFileReconcileState({
      path: '/sessions/a.jsonl',
      mtimeMs: 1_000,
      size: 200,
      verdict: 'imported',
      inode: 7,
      byteOffset: 120,
    });
    recordSkipVerdict('/sessions/a.jsonl', 2_000, 300, 'no-usage');

    expect(lookupFileReconcileState('/sessions/a.jsonl')).toEqual({
      path: '/sessions/a.jsonl',
      mtimeMs: 2_000,
      size: 300,
      verdict: 'no-usage',
      inode: null,
      byteOffset: null,
      prefixHash: null,
    });
  });

  it('loadAllFileReconcileStates returns every row keyed by path', () => {
    recordFileReconcileState({ path: '/sessions/a.jsonl', mtimeMs: 1_000, size: 200, verdict: 'imported', inode: 7, byteOffset: 120 });
    recordSkipVerdict('/sessions/b.jsonl', 2_000, 300, 'no-usage');

    const states = loadAllFileReconcileStates();

    expect(states.size).toBe(2);
    expect(states.get('/sessions/a.jsonl')).toEqual({
      path: '/sessions/a.jsonl', mtimeMs: 1_000, size: 200, verdict: 'imported', inode: 7, byteOffset: 120, prefixHash: null,
    });
    expect(states.get('/sessions/b.jsonl')).toEqual({
      path: '/sessions/b.jsonl', mtimeMs: 2_000, size: 300, verdict: 'no-usage', inode: null, byteOffset: null, prefixHash: null,
    });
  });

  it('recordFileReconcileStates persists every state in one call', () => {
    recordFileReconcileStates([
      { path: '/sessions/a.jsonl', mtimeMs: 1_000, size: 200, verdict: 'imported', inode: 7, byteOffset: 120 },
      { path: '/sessions/b.jsonl', mtimeMs: 2_000, size: 300, verdict: 'no-usage', inode: 8, byteOffset: 300 },
      { path: '/sessions/c.jsonl', mtimeMs: 3_000, size: 400, verdict: 'unknown-model', inode: 9, byteOffset: 400 },
    ]);

    expect(lookupFileReconcileState('/sessions/a.jsonl')).toMatchObject({ mtimeMs: 1_000, size: 200, inode: 7, byteOffset: 120 });
    expect(lookupFileReconcileState('/sessions/b.jsonl')).toMatchObject({ mtimeMs: 2_000, size: 300, inode: 8, byteOffset: 300 });
    expect(lookupFileReconcileState('/sessions/c.jsonl')).toMatchObject({ mtimeMs: 3_000, size: 400, inode: 9, byteOffset: 400 });
  });

  it('recordFileReconcileStates rolls back the whole batch when one row fails', () => {
    expect(() => recordFileReconcileStates([
      { path: '/sessions/ok-1.jsonl', mtimeMs: 1_000, size: 200, verdict: 'imported' },
      { path: '/sessions/bad.jsonl', mtimeMs: 1_000, size: null as never, verdict: 'imported' },
      { path: '/sessions/ok-2.jsonl', mtimeMs: 1_000, size: 200, verdict: 'imported' },
    ])).toThrow();

    expect(lookupFileReconcileState('/sessions/ok-1.jsonl')).toBeNull();
    expect(lookupFileReconcileState('/sessions/bad.jsonl')).toBeNull();
    expect(lookupFileReconcileState('/sessions/ok-2.jsonl')).toBeNull();
  });

  it('recordFileReconcileStates with an empty list writes nothing', () => {
    expect(() => recordFileReconcileStates([])).not.toThrow();
    expect(loadAllFileReconcileStates().size).toBe(0);
  });
});

describe('resolveIncrementalOffset', () => {
  const prev = (overrides: Partial<FileReconcileState> = {}): FileReconcileState => ({
    path: '/sessions/a.jsonl',
    mtimeMs: 1_000,
    size: 200,
    verdict: 'imported',
    inode: 7,
    byteOffset: 200,
    prefixHash: 'hash',
    ...overrides,
  });

  it('is unchanged when mtime and size match on the same inode', () => {
    expect(resolveIncrementalOffset(prev(), { mtimeMs: 1_000, size: 200, ino: 7 })).toEqual({ unchanged: true });
  });

  it('is unchanged when mtime and size match and no inode was stored', () => {
    expect(resolveIncrementalOffset(prev({ inode: null, byteOffset: null }), { mtimeMs: 1_000, size: 200, ino: 9 }))
      .toEqual({ unchanged: true });
  });

  it('tails from the cursor on same-inode strict growth', () => {
    expect(resolveIncrementalOffset(prev({ byteOffset: 180 }), { mtimeMs: 2_000, size: 260, ino: 7 }))
      .toEqual({ unchanged: false, startOffset: 180 });
  });

  it('reads from 0 for a new inode with identical mtime and size', () => {
    expect(resolveIncrementalOffset(prev(), { mtimeMs: 1_000, size: 200, ino: 8 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('reads from 0 for a same-size rewrite with a new mtime', () => {
    expect(resolveIncrementalOffset(prev(), { mtimeMs: 2_000, size: 200, ino: 7 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('reads from 0 after truncation', () => {
    expect(resolveIncrementalOffset(prev(), { mtimeMs: 2_000, size: 100, ino: 7 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('reads from 0 when the stored inode is 0', () => {
    expect(resolveIncrementalOffset(prev({ inode: 0 }), { mtimeMs: 2_000, size: 260, ino: 0 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('never tails on an inode past Number.MAX_SAFE_INTEGER (precision lost)', () => {
    const lossy = 2 ** 60;
    expect(resolveIncrementalOffset(prev({ inode: lossy, byteOffset: 180 }), { mtimeMs: 2_000, size: 260, ino: lossy }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('reads from 0 when the cursor is null', () => {
    expect(resolveIncrementalOffset(prev({ byteOffset: null }), { mtimeMs: 2_000, size: 260, ino: 7 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });

  it('reads from 0 when there is no previous state', () => {
    expect(resolveIncrementalOffset(null, { mtimeMs: 1_000, size: 200, ino: 7 }))
      .toEqual({ unchanged: false, startOffset: 0 });
  });
});
