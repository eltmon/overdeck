import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openEmbeddingsDb, dimensionsForModel } from '../conversation-embeddings-db.js';
import type { ChunkInsert, EmbeddingsDbHandle } from '../conversation-embeddings-db.js';
import { applyConnectionPragmas, openDatabase, type SqliteDatabase } from '../driver.js';
import { splitTextIntoWindows } from '../../conversation-search/chunker.js';

vi.mock('../driver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../driver.js')>();
  return { ...actual, applyConnectionPragmas: vi.fn(actual.applyConnectionPragmas) };
});

const require = createRequire(import.meta.url);
const sqliteVec = require('sqlite-vec') as { getLoadablePath: () => string };

let tmpDir: string | undefined;
let handle: EmbeddingsDbHandle | undefined;

function makeTmpDir(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'pan-embeddings-'));
  mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
}

function makeChunk(overrides: Partial<ChunkInsert> = {}): ChunkInsert {
  return {
    sessionId: 'session-abc',
    projectId: 'overdeck',
    role: 'assistant',
    ts: '2026-06-02T00:00:00.000Z',
    byteOffset: 0,
    charLength: 17,
    text: 'Hello world chunk',
    tokenCount: 3,
    indexedAt: '2026-06-02T00:00:01.000Z',
    ...overrides,
  };
}

function openRawDb(dbPath: string): SqliteDatabase {
  const db = openDatabase(dbPath, { allowExtension: true });
  db.loadExtension(sqliteVec.getLoadablePath());
  return db;
}

afterEach(() => {
  handle?.close();
  handle = undefined;
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

describe('conversation-embeddings-db', () => {
  describe('openEmbeddingsDb', () => {
    it('opens successfully and reports available=true', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      expect(handle.available).toBe(true);
      expect(handle.dimensions).toBe(8);
      expect(handle.unavailableReason).toBeUndefined();
    });

    it('creates the db directory if it does not exist', () => {
      const dir = makeTmpDir();
      const nested = join(dir, 'nested', 'conversations');
      handle = openEmbeddingsDb(join(nested, 'embeddings.db'), 8);
      expect(handle.available).toBe(true);
    });

    it('returns available=false for a path that cannot be created', () => {
      const dir = makeTmpDir();
      const notADirectory = join(dir, 'not-a-directory');
      writeFileSync(notADirectory, 'file blocks directory creation');

      handle = openEmbeddingsDb(join(notADirectory, 'embeddings.db'), 8);
      expect(handle.available).toBe(false);
      expect(handle.unavailableReason).toMatch(/failed to open db/i);
    });

    it('returns available=false when sqlite-vec cannot be loaded', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8, { sqliteVecPath: join(dir, 'missing-vec0.so') });
      expect(handle.available).toBe(false);
      expect(handle.unavailableReason).toMatch(/sqlite-vec extension failed to load/i);
    });

    it('returns available=false and meaningful reason when dimension mismatches existing DB', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');

      const first = openEmbeddingsDb(dbPath, 8);
      expect(first.available).toBe(true);
      first.close();

      handle = openEmbeddingsDb(dbPath, 16);
      expect(handle.available).toBe(false);
      expect(handle.unavailableReason).toMatch(/dimension mismatch/i);
    });

    it('applies the bounded connection pragmas on open', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      vi.mocked(applyConnectionPragmas).mockClear();
      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      expect(applyConnectionPragmas).toHaveBeenCalledTimes(1);
      expect(applyConnectionPragmas).toHaveBeenCalledWith(expect.anything(), { cacheSizeKiB: 16000, mmapSizeBytes: 0, foreignKeys: true });
      handle.close();
      handle = undefined;

      const raw = openDatabase(dbPath);
      try {
        expect(raw.pragma('journal_mode', { simple: true })).toBe('wal');
      } finally {
        raw.close();
      }
    });

    it('can be reopened with the same dimension (idempotent init)', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');

      const first = openEmbeddingsDb(dbPath, 8);
      expect(first.available).toBe(true);
      first.close();

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
    });
  });

  describe('schema', () => {
    it('creates chunks, chunks_fts, chunks_vec, file_cursors, and db_config tables', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        const names = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'virtual table')`).all().map((row: { name: string }) => row.name);
        expect(names).toEqual(expect.arrayContaining(['chunks', 'chunks_fts', 'chunks_vec', 'file_cursors', 'db_config']));
      } finally {
        db.close();
      }
    });

    it('stores the configured dimensions in db_config', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 4);
      expect(handle.available).toBe(true);
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare(`SELECT value FROM db_config WHERE key = 'dimensions'`).get()).toEqual({ value: '4' });
      } finally {
        db.close();
      }
    });
  });

  describe('schema v2 migration (PAN-3982)', () => {
    const parent = '3f2b1a4c-5d6e-4f70-8a91-b2c3d4e5f607';

    /** A v1 DB: no parent_session_id column, user_version 1, one subagent + one top-level chunk and cursor. */
    function buildV1Db(dir: string): string {
      const dbPath = join(dir, 'embeddings.db');
      const created = openEmbeddingsDb(dbPath, 8);
      expect(created.available).toBe(true);
      created.close();
      const db = openRawDb(dbPath);
      try {
        db.exec('ALTER TABLE chunks DROP COLUMN parent_session_id');
        db.pragma('user_version = 1');
        db.prepare(`INSERT OR REPLACE INTO db_config(key, value) VALUES ('schema_version', '1')`).run();
        const insertChunk = db.prepare(`INSERT INTO chunks(session_id, project_id, role, ts, byte_offset, char_length, text, token_count, indexed_at) VALUES (?, 'enc', 'user', NULL, 0, 4, ?, 1, 'now')`);
        const insertCursor = db.prepare(`INSERT INTO file_cursors(file_path, byte_offset, updated_at) VALUES (?, 10, 'now')`);
        insertChunk.run('agent-abc', 'subagent text');
        insertCursor.run(join(dir, 'projects', 'enc', parent, 'subagents', 'agent-abc.jsonl'));
        insertChunk.run(parent, 'parent text');
        insertCursor.run(join(dir, 'projects', 'enc', `${parent}.jsonl`));
      } finally {
        db.close();
      }
      return dbPath;
    }

    function readParents(dbPath: string): { rows: Record<string, string | null>; userVersion: number; schemaVersion: string } {
      const db = openRawDb(dbPath);
      try {
        const rows = Object.fromEntries(
          (db.prepare('SELECT session_id, parent_session_id FROM chunks').all() as Array<{ session_id: string; parent_session_id: string | null }>)
            .map((row) => [row.session_id, row.parent_session_id]),
        );
        return {
          rows,
          userVersion: db.pragma('user_version', { simple: true }) as number,
          schemaVersion: (db.prepare(`SELECT value FROM db_config WHERE key = 'schema_version'`).get() as { value: string }).value,
        };
      } finally {
        db.close();
      }
    }

    it('adds the column and backfills subagent parents from file_cursors', () => {
      const dbPath = buildV1Db(makeTmpDir());

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      handle.close();
      handle = undefined;

      expect(readParents(dbPath)).toEqual({ rows: { 'agent-abc': parent, [parent]: null }, userVersion: 4, schemaVersion: '4' });

      const again = openEmbeddingsDb(dbPath, 8);
      expect(again.available).toBe(true);
      again.close();
      expect(readParents(dbPath).rows).toEqual({ 'agent-abc': parent, [parent]: null });
    });

    it('tolerates two handles opening a v1 DB back-to-back', () => {
      const dbPath = buildV1Db(makeTmpDir());
      const first = openEmbeddingsDb(dbPath, 8);
      const second = openEmbeddingsDb(dbPath, 8);
      try {
        expect(first.available).toBe(true);
        expect(second.available).toBe(true);
      } finally {
        first.close();
        second.close();
      }
    });

    it('skips the backfill once the DB is at v2', () => {
      const dir = makeTmpDir();
      const dbPath = buildV1Db(dir);
      const db = openRawDb(dbPath);
      try {
        db.exec('ALTER TABLE chunks ADD COLUMN parent_session_id TEXT');
        db.pragma('user_version = 2');
      } finally {
        db.close();
      }

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      handle.close();
      handle = undefined;

      expect(readParents(dbPath).rows['agent-abc']).toBeNull();
    });
  });

  describe('upsertChunk', () => {
    it('inserts a chunk and returns a positive rowid', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      const rowid = handle.upsertChunk(makeChunk());
      expect(rowid).toBeGreaterThan(0);
    });

    it('stores chunker record fields in the chunks table', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const rowid = handle.upsertChunk(makeChunk({
        sessionId: 'session-fields',
        projectId: 'project-fields',
        role: 'user',
        ts: '2026-06-02T01:02:03.000Z',
        byteOffset: 128,
        charLength: 42,
        text: 'field check text',
        tokenCount: 4,
        parentSessionId: 'p-1',
      }));
      expect(handle.searchBm25('field', 5)[0]).toMatchObject({ sessionId: 'session-fields', parentSessionId: 'p-1' });
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare(`SELECT session_id, project_id, parent_session_id, role, ts, byte_offset, char_length, text, token_count FROM chunks WHERE rowid = ?`).get(rowid)).toEqual({
          session_id: 'session-fields',
          project_id: 'project-fields',
          parent_session_id: 'p-1',
          role: 'user',
          ts: '2026-06-02T01:02:03.000Z',
          byte_offset: 128,
          char_length: 42,
          text: 'field check text',
          token_count: 4,
        });
      } finally {
        db.close();
      }
    });

    it('returns the same rowid and does not duplicate on conflict', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const chunk = makeChunk({ sessionId: 'session-abc', byteOffset: 0, text: 'First content', tokenCount: 2 });
      const rowid1 = handle.upsertChunk(chunk);
      const rowid2 = handle.upsertChunk({ ...chunk, text: 'Updated content', charLength: 15 });
      expect(rowid1).toBe(rowid2);
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare(`SELECT count(*) AS count FROM chunks WHERE session_id = ? AND byte_offset = ?`).get('session-abc', 0)).toEqual({ count: 1 });
        expect(db.prepare(`SELECT text FROM chunks WHERE rowid = ?`).get(rowid1)).toEqual({ text: 'Updated content' });
      } finally {
        db.close();
      }
    });

    it('assigns distinct rowids for different (sessionId, byteOffset) pairs', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      const r1 = handle.upsertChunk(makeChunk({ sessionId: 'sess', byteOffset: 0, text: 'chunk A' }));
      const r2 = handle.upsertChunk(makeChunk({ sessionId: 'sess', byteOffset: 100, text: 'chunk B' }));
      const r3 = handle.upsertChunk(makeChunk({ sessionId: 'sess2', byteOffset: 0, text: 'chunk C' }));
      expect(new Set([r1, r2, r3]).size).toBe(3);
    });
  });

  describe('searchBm25 order (PAN-5677)', () => {
    function indexNeedleChunks(dir: string): EmbeddingsDbHandle {
      const db = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      db.upsertChunk(makeChunk({ sessionId: 'session-jan', byteOffset: 0, ts: '2026-01-01T00:00:00.000Z', text: 'needle needle needle strongest match' }));
      db.upsertChunk(makeChunk({ sessionId: 'session-mar', byteOffset: 0, ts: '2026-03-01T00:00:00.000Z', text: 'a single needle mention' }));
      db.upsertChunk(makeChunk({ sessionId: 'session-null', byteOffset: 0, ts: null, text: 'needle with no timestamp' }));
      db.upsertChunk(makeChunk({ sessionId: 'session-feb', byteOffset: 0, ts: '2026-02-01T00:00:00.000Z', text: 'needle mentioned once here' }));
      return db;
    }

    it("order 'recent' returns the newest matching chunks first, NULL ts last", () => {
      const dir = makeTmpDir();
      handle = indexNeedleChunks(dir);
      const rows = handle.searchBm25('needle', 3, 'recent');
      expect(rows.map((row) => row.sessionId)).toEqual(['session-mar', 'session-feb', 'session-jan']);
    });

    it("order 'recent' returns the newest match of each session and no injected text (PAN-2649)", () => {
      handle = indexNeedleChunks(makeTmpDir());
      handle.upsertChunk(makeChunk({ sessionId: 'session-jan', byteOffset: 100, ts: '2026-04-01T00:00:00.000Z', text: 'the newest needle of January' }));
      handle.upsertChunk(makeChunk({ sessionId: 'session-feb', byteOffset: 100, ts: '2026-05-01T00:00:00.000Z', text: 'an injected needle', origin: 'injected' }));
      handle.upsertChunk(makeChunk({ sessionId: 'session-injected', byteOffset: 0, ts: '2026-06-01T00:00:00.000Z', text: 'an injected needle', origin: 'injected' }));
      const rows = handle.searchBm25('needle', 10, 'recent');
      expect(rows.map(({ sessionId, byteOffset, ts, text }) => [sessionId, byteOffset, ts, text])).toEqual([
        ['session-jan', 100, '2026-04-01T00:00:00.000Z', 'the newest needle of January'],
        ['session-mar', 0, '2026-03-01T00:00:00.000Z', 'a single needle mention'],
        ['session-feb', 0, '2026-02-01T00:00:00.000Z', 'needle mentioned once here'],
        ['session-null', 0, null, 'needle with no timestamp'],
      ]);
    });

    it('default order returns the strongest BM25 match first, unchanged from before this change', () => {
      const dir = makeTmpDir();
      handle = indexNeedleChunks(dir);
      const rows = handle.searchBm25('needle', 1);
      expect(rows[0]?.sessionId).toBe('session-jan');
    });
  });

  describe('upsertEmbedding', () => {
    it('stores a Float32Array embedding for a chunk rowid', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      const rowid = handle.upsertChunk(makeChunk());
      expect(() => handle?.upsertEmbedding(rowid, new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]))).not.toThrow();
    });

    it('overwrites the embedding on a second call for the same rowid (idempotent)', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      const rowid = handle.upsertChunk(makeChunk());
      handle.upsertEmbedding(rowid, new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]));
      expect(() => handle?.upsertEmbedding(rowid, new Float32Array(8).fill(0.5))).not.toThrow();
    });

    it('rejects vectors with the wrong dimension', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      const rowid = handle.upsertChunk(makeChunk());
      expect(() => handle?.upsertEmbedding(rowid, new Float32Array(7))).toThrow(/dimension mismatch/i);
    });
  });

  describe('file cursors', () => {
    it('returns 0 for an unknown file', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      expect(handle.getCursor('/some/file.jsonl')).toBe(0);
    });

    it('stores and retrieves a cursor', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      handle.setCursor('/some/file.jsonl', 4096);
      expect(handle.getCursor('/some/file.jsonl')).toBe(4096);
    });

    it('updates an existing cursor', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      handle.setCursor('/file.jsonl', 1024);
      handle.setCursor('/file.jsonl', 2048);
      expect(handle.getCursor('/file.jsonl')).toBe(2048);
    });

    it('tracks independent cursors for different files', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      handle.setCursor('/a.jsonl', 100);
      handle.setCursor('/b.jsonl', 200);
      expect(handle.getCursor('/a.jsonl')).toBe(100);
      expect(handle.getCursor('/b.jsonl')).toBe(200);
    });
  });

  describe('getStats', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns chunk count, indexed file count, and latest indexed timestamp', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);
      handle.upsertChunk(makeChunk({ sessionId: 'stats-a', byteOffset: 0, indexedAt: '2026-06-02T01:00:00.000Z' }));
      handle.upsertChunk(makeChunk({ sessionId: 'stats-b', byteOffset: 0, indexedAt: '2026-06-02T02:00:00.000Z' }));

      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-02T03:00:00.000Z'));
      handle.setCursor('/tmp/session-a.jsonl', 100);

      expect(handle.getStats()).toEqual({
        chunkCount: 2,
        indexedFileCount: 1,
        lastIndexedAt: '2026-06-02T03:00:00.000Z',
      });
    });

    it('does not count a cursor reset to 0 toward lastIndexedAt', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'embeddings.db'), 8);

      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-02T01:00:00.000Z'));
      handle.setCursor('/tmp/session-a.jsonl', 100);

      vi.setSystemTime(new Date('2026-06-02T02:00:00.000Z'));
      handle.setCursor('/tmp/session-b.jsonl', 200);

      vi.setSystemTime(new Date('2026-06-02T03:00:00.000Z'));
      handle.setCursor('/tmp/session-b.jsonl', 0);

      expect(handle.getStats().lastIndexedAt).toBe('2026-06-02T01:00:00.000Z');
    });
  });

  describe('schema v4 chunk counter (PAN-6437)', () => {
    function rawCount(raw: SqliteDatabase): number {
      return (raw.prepare('SELECT COUNT(*) AS count FROM chunks').get() as { count: number }).count;
    }

    it('migrates a v3 DB to v4 and backfills chunks_meta with the existing chunk count', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      for (const offset of [0, 100, 200, 300]) handle.upsertChunk(makeChunk({ byteOffset: offset }));
      handle.close();
      handle = undefined;

      const raw = openRawDb(dbPath);
      try {
        raw.exec('DROP TRIGGER chunks_meta_ai; DROP TRIGGER chunks_meta_ad; DROP TABLE chunks_meta;');
        raw.pragma('user_version = 3');
      } finally {
        raw.close();
      }

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      expect(handle.getStats().chunkCount).toBe(4);
      handle.close();
      handle = undefined;

      const after = openRawDb(dbPath);
      try {
        expect(after.pragma('user_version', { simple: true })).toBe(4);
      } finally {
        after.close();
      }
    });

    it('keeps chunk_count exact across insert, conflict-update, deleteSession and purgeChunksInLineRanges', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const raw = openRawDb(dbPath);
      try {
        const expectExact = (expected: number) => {
          expect(rawCount(raw)).toBe(expected);
          expect(handle!.getStats().chunkCount).toBe(expected);
        };
        expectExact(0);

        for (const offset of [0, 100, 200, 300]) {
          const rowid = handle.upsertChunk(makeChunk({ sessionId: 's', byteOffset: offset, text: `s ${offset}` }));
          handle.upsertEmbedding(rowid, new Float32Array(8).fill(0.1), null);
        }
        handle.upsertChunk(makeChunk({ sessionId: 'gone', byteOffset: 0 }));
        handle.upsertChunk(makeChunk({ sessionId: 'gone', byteOffset: 50 }));
        expectExact(6);

        handle.upsertChunk(makeChunk({ sessionId: 's', byteOffset: 100, text: 's 100 re-indexed' }));
        expectExact(6);

        handle.deleteSession('gone');
        expectExact(4);

        expect(handle.purgeChunksInLineRanges('s', [[90, 210]])).toEqual({ done: true, processed: 2 });
        expectExact(2);
      } finally {
        raw.close();
      }
    });

    it('getStats reads the counter, not a table scan', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.upsertChunk(makeChunk());

      const raw = openRawDb(dbPath);
      try {
        raw.exec('UPDATE chunks_meta SET chunk_count = 999 WHERE id = 1');
      } finally {
        raw.close();
      }

      expect(handle.getStats().chunkCount).toBe(999);
    });

    it('does not rerun the v4 migration when a v4 DB is reopened', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.upsertChunk(makeChunk());
      handle.close();
      handle = undefined;

      const raw = openRawDb(dbPath);
      try {
        raw.exec('UPDATE chunks_meta SET chunk_count = 999 WHERE id = 1');
      } finally {
        raw.close();
      }

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.getStats().chunkCount).toBe(999);
    });
  });

  describe('runInTransaction (PAN-6437)', () => {
    function chunkCount(dbPath: string): number {
      const raw = openRawDb(dbPath);
      try {
        return (raw.prepare('SELECT COUNT(*) AS count FROM chunks').get() as { count: number }).count;
      } finally {
        raw.close();
      }
    }

    it('runInTransaction commits all writes once fn returns', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const result = handle.runInTransaction(() => {
        for (const offset of [0, 100, 200]) handle!.upsertChunk(makeChunk({ byteOffset: offset }));
        return 'done';
      });
      expect(result).toBe('done');
      expect(chunkCount(dbPath)).toBe(3);
    });

    it('runInTransaction rolls back every write when fn throws', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.upsertChunk(makeChunk({ byteOffset: 0 }));
      const boom = new Error('boom');
      expect(() => handle!.runInTransaction(() => {
        handle!.upsertChunk(makeChunk({ byteOffset: 100 }));
        handle!.upsertChunk(makeChunk({ byteOffset: 200 }));
        throw boom;
      })).toThrow(boom);
      expect(chunkCount(dbPath)).toBe(1);
      expect(handle.getStats().chunkCount).toBe(1);

      handle.runInTransaction(() => handle!.upsertChunk(makeChunk({ byteOffset: 300 })));
      expect(chunkCount(dbPath)).toBe(2);
    });

    it('a nested runInTransaction joins the outer transaction', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      expect(() => handle!.runInTransaction(() => {
        handle!.upsertChunk(makeChunk({ byteOffset: 0 }));
        const inner = handle!.runInTransaction(() => handle!.upsertChunk(makeChunk({ byteOffset: 100 })));
        expect(inner).toBeGreaterThan(0);
        throw new Error('outer fails after inner returned');
      })).toThrow('outer fails after inner returned');
      expect(chunkCount(dbPath)).toBe(0);
    });

    it('deleteSession removes chunks, vectors, bit and int8 rows together', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      for (const [sessionId, offset] of [['gone', 0], ['gone', 100], ['keep', 0]] as const) {
        const rowid = handle.upsertChunk(makeChunk({ sessionId, byteOffset: offset }));
        handle.upsertEmbedding(rowid, new Float32Array(8).fill(0.3), null);
      }

      handle.deleteSession('gone');
      handle.close();
      handle = undefined;

      const raw = openRawDb(dbPath);
      try {
        for (const table of ['chunks', 'chunks_vec', 'chunks_vec_bit', 'chunk_vec_i8']) {
          expect((raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count, table).toBe(1);
        }
        expect(raw.prepare('SELECT session_id FROM chunks').all()).toEqual([{ session_id: 'keep' }]);
      } finally {
        raw.close();
      }
    });
  });

  describe('deleteSession', () => {
    it('removes all chunks and embeddings for a session without affecting others', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);

      const r1 = handle.upsertChunk(makeChunk({ sessionId: 'keep', byteOffset: 0, text: 'keep this' }));
      handle.upsertEmbedding(r1, new Float32Array(8).fill(0.1));

      const r2 = handle.upsertChunk(makeChunk({ sessionId: 'delete-me', byteOffset: 0, text: 'delete this' }));
      handle.upsertEmbedding(r2, new Float32Array(8).fill(0.2));

      handle.deleteSession('delete-me');
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare(`SELECT count(*) AS count FROM chunks WHERE session_id = 'keep'`).get()).toEqual({ count: 1 });
        expect(db.prepare(`SELECT count(*) AS count FROM chunks WHERE session_id = 'delete-me'`).get()).toEqual({ count: 0 });
      } finally {
        db.close();
      }
    });
  });

  describe('schema v3 (PAN-5850)', () => {
    /** A v2 DB built with the v2 DDL: no origin, no upgrade_version, the any-column update trigger, no bit tables. */
    function buildV2Db(dir: string): string {
      const dbPath = join(dir, 'embeddings.db');
      const db = openRawDb(dbPath);
      try {
        db.exec(`
          CREATE TABLE chunks (
            rowid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL,
            parent_session_id TEXT, role TEXT NOT NULL, ts TEXT, byte_offset INTEGER NOT NULL,
            char_length INTEGER NOT NULL, text TEXT NOT NULL, token_count INTEGER NOT NULL DEFAULT 0,
            indexed_at TEXT NOT NULL, UNIQUE(session_id, byte_offset)
          );
          CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='rowid', tokenize='porter ascii');
          CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
            INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
          END;
          CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
            INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
          END;
          CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
          END;
          CREATE TABLE file_cursors (file_path TEXT PRIMARY KEY, byte_offset INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
          CREATE TABLE db_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[8]);
          INSERT INTO db_config(key, value) VALUES ('dimensions', '8'), ('schema_version', '2');
          INSERT INTO chunks(session_id, project_id, role, byte_offset, char_length, text, indexed_at) VALUES ('s1', 'p', 'user', 0, 5, 'alpha', 'now');
          INSERT INTO chunks(session_id, project_id, role, byte_offset, char_length, text, indexed_at) VALUES ('s1', 'p', 'assistant', 10, 4, 'beta', 'now');
          INSERT INTO file_cursors(file_path, byte_offset, updated_at) VALUES ('/x/s1.jsonl', 20, 'now');
        `);
        db.pragma('user_version = 2');
      } finally {
        db.close();
      }
      return dbPath;
    }

    function configValue(db: SqliteDatabase, key: string): string | undefined {
      return (db.prepare('SELECT value FROM db_config WHERE key = ?').get(key) as { value: string } | undefined)?.value;
    }

    function hasColumnRaw(db: SqliteDatabase, table: string, column: string): boolean {
      return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some((c) => c.name === column);
    }

    function tableNames(db: SqliteDatabase): string[] {
      return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((row) => row.name);
    }

    it('migrates a v2 DB: origin and upgrade_version columns, text-only trigger, bit and int8 tables, upgrade state', () => {
      const dbPath = buildV2Db(makeTmpDir());

      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.available).toBe(true);
      expect(handle.vectorIndexState()).toEqual({ kind: 'bit-building', progressPercent: 0 });
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(hasColumnRaw(db, 'chunks', 'origin')).toBe(true);
        expect(hasColumnRaw(db, 'file_cursors', 'upgrade_version')).toBe(true);
        const trigger = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chunks_au'`).get() as { sql: string };
        expect(trigger.sql).toContain('UPDATE OF text');
        expect(tableNames(db)).toEqual(expect.arrayContaining(['chunks_vec_bit', 'chunk_vec_i8']));
        expect(db.pragma('user_version', { simple: true })).toBe(4);
        expect(configValue(db, 'schema_version')).toBe('4');
        expect(configValue(db, 'upgrade_v3_origin_until')).toBe('2');
        expect(configValue(db, 'upgrade_v3_origin_cursor')).toBe('0');
        expect(configValue(db, 'upgrade_v3_bit_until')).toBe('2');
        expect(configValue(db, 'upgrade_v3_bit_cursor')).toBe('0');
        expect(db.prepare('SELECT upgrade_version FROM file_cursors').get()).toEqual({ upgrade_version: 0 });
        expect(db.prepare('SELECT origin FROM chunks WHERE rowid = 1').get()).toEqual({ origin: null });
      } finally {
        db.close();
      }

      // Reopening keeps the seeded state.
      const again = openEmbeddingsDb(dbPath, 8);
      try {
        expect(again.vectorIndexState()).toEqual({ kind: 'bit-building', progressPercent: 0 });
      } finally {
        again.close();
      }
    });

    it('tolerates two handles opening a v2 DB back-to-back', () => {
      const dbPath = buildV2Db(makeTmpDir());
      const first = openEmbeddingsDb(dbPath, 8);
      const second = openEmbeddingsDb(dbPath, 8);
      try {
        expect(first.available).toBe(true);
        expect(second.available).toBe(true);
      } finally {
        first.close();
        second.close();
      }
    });

    it('does not rewrite the FTS index when only origin changes', () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const rowid = handle.upsertChunk(makeChunk({ text: 'alpha', role: 'user' }));
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        const matchRowids = () => (db.prepare(`SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'alpha'`).all() as Array<{ rowid: number }>).map((row) => row.rowid);
        expect(matchRowids()).toEqual([rowid]);
        db.prepare(`UPDATE chunks SET origin = 'injected' WHERE rowid = ?`).run(rowid);
        expect(matchRowids()).toEqual([rowid]);
        const trigger = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chunks_au'`).get() as { sql: string };
        expect(trigger.sql).toContain('UPDATE OF text');

        const matches = () => (db.prepare(`SELECT count(*) AS count FROM chunks_fts WHERE chunks_fts MATCH 'alpha'`).get() as { count: number }).count;
        // Remove the FTS entry by hand; an update trigger that fired on origin would re-add it.
        db.prepare(`INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', ?, 'alpha')`).run(rowid);
        expect(matches()).toBe(0);
        db.prepare(`UPDATE chunks SET origin = 'prompt' WHERE rowid = ?`).run(rowid);
        expect(matches()).toBe(0);
      } finally {
        db.close();
      }
    });

    it('stores origin through upsertChunk and returns it from searchBm25', () => {
      handle = openEmbeddingsDb(join(makeTmpDir(), 'embeddings.db'), 8);
      const rowid = handle.upsertChunk(makeChunk({ role: 'user', origin: 'injected', text: 'origin check' }));
      expect(handle.searchBm25('origin', 5)[0]).toMatchObject({ rowid, origin: 'injected' });
      handle.upsertChunk(makeChunk({ role: 'user', origin: 'prompt', text: 'origin check' }));
      expect(handle.searchBm25('origin', 5)[0]).toMatchObject({ rowid, origin: 'prompt' });
      const assistant = handle.upsertChunk(makeChunk({ byteOffset: 50, text: 'assistant origin' }));
      expect(handle.searchBm25('assistant', 5)[0]).toMatchObject({ rowid: assistant, origin: null });
    });

    it('writes bit rows with is_prompt from origin and int8 rows on upsertEmbedding', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const prompt = handle.upsertChunk(makeChunk({ byteOffset: 0, role: 'user', origin: 'prompt' }));
      const reply = handle.upsertChunk(makeChunk({ byteOffset: 100 }));
      handle.upsertEmbedding(prompt, new Float32Array([0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7, -0.8]), 'prompt');
      handle.upsertEmbedding(reply, new Float32Array(8).fill(0.3), null);
      // Re-embedding replaces both rows instead of failing on a duplicate rowid.
      handle.upsertEmbedding(prompt, new Float32Array([0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7, -0.8]), 'prompt');
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare('SELECT rowid, is_prompt FROM chunks_vec_bit ORDER BY rowid').all()).toEqual([
          { rowid: prompt, is_prompt: 1 },
          { rowid: reply, is_prompt: 0 },
        ]);
        expect(db.prepare('SELECT rowid, length(embedding) AS bytes FROM chunk_vec_i8 ORDER BY rowid').all()).toEqual([
          { rowid: prompt, bytes: 8 },
          { rowid: reply, bytes: 8 },
        ]);
      } finally {
        db.close();
      }
    });

    it('deleteSession clears the session bit and int8 rows', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const keep = handle.upsertChunk(makeChunk({ sessionId: 'keep', byteOffset: 0 }));
      const gone = handle.upsertChunk(makeChunk({ sessionId: 'gone', byteOffset: 0 }));
      handle.upsertEmbedding(keep, new Float32Array(8).fill(0.1), 'prompt');
      handle.upsertEmbedding(gone, new Float32Array(8).fill(0.2), 'prompt');
      handle.deleteSession('gone');
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare('SELECT rowid FROM chunks_vec_bit').all()).toEqual([{ rowid: keep }]);
        expect(db.prepare('SELECT rowid FROM chunk_vec_i8').all()).toEqual([{ rowid: keep }]);
      } finally {
        db.close();
      }
    });

    it('setCursor marks a new file upgraded and leaves an existing row alone', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.setCursor('/x/new.jsonl', 10);
      handle.close();
      handle = undefined;

      const db = openRawDb(dbPath);
      try {
        expect(db.prepare('SELECT upgrade_version FROM file_cursors WHERE file_path = ?').get('/x/new.jsonl')).toEqual({ upgrade_version: 3 });
        db.prepare('UPDATE file_cursors SET upgrade_version = 0').run();
      } finally {
        db.close();
      }

      handle = openEmbeddingsDb(dbPath, 8);
      handle.setCursor('/x/new.jsonl', 20);
      handle.close();
      handle = undefined;

      const reopened = openRawDb(dbPath);
      try {
        expect(reopened.prepare('SELECT byte_offset, upgrade_version FROM file_cursors WHERE file_path = ?').get('/x/new.jsonl')).toEqual({ byte_offset: 20, upgrade_version: 0 });
      } finally {
        reopened.close();
      }
    });

    it('reports bit-ready for a fresh DB and float-only when dimensions are not a multiple of 8', () => {
      const dir = makeTmpDir();
      handle = openEmbeddingsDb(join(dir, 'fresh.db'), 8);
      expect(handle.vectorIndexState()).toEqual({ kind: 'bit-ready' });
      handle.close();

      handle = openEmbeddingsDb(join(dir, 'twelve.db'), 12);
      expect(handle.available).toBe(true);
      expect(handle.vectorIndexState()).toEqual({ kind: 'float-only' });
      const rowid = handle.upsertChunk(makeChunk());
      expect(() => handle?.upsertEmbedding(rowid, new Float32Array(12).fill(0.1), 'prompt')).not.toThrow();
    });

    it('reports bit-building progress from the backfill cursor', () => {
      const dbPath = buildV2Db(makeTmpDir());
      handle = openEmbeddingsDb(dbPath, 8);
      handle.close();
      handle = undefined;
      const db = openRawDb(dbPath);
      try {
        db.prepare(`UPDATE db_config SET value = '1' WHERE key = 'upgrade_v3_bit_cursor'`).run();
      } finally {
        db.close();
      }
      handle = openEmbeddingsDb(dbPath, 8);
      expect(handle.vectorIndexState()).toEqual({ kind: 'bit-building', progressPercent: 50 });
    });
  });

  describe('searchVectorTwoStage (PAN-5850)', () => {
    const query = Float32Array.from({ length: 8 }, (_, j) => 0.1 * Math.cos(j));

    /**
     * Chunk i sits at L2 distance 0.02 * ((17 * i) % 40 + 1) from `query`, so
     * neighbours are 0.02 apart: far more than int8 rounding moves a distance,
     * and the exact and int8 orders agree.
     */
    function vectorFor(i: number): Float32Array {
      const direction = Array.from({ length: 8 }, (_, j) => Math.sin(i * 1.3 + j * 0.7));
      const norm = Math.hypot(...direction);
      const distance = 0.02 * (((i * 17) % 40) + 1);
      return Float32Array.from(direction, (x, j) => query[j]! + (distance * x) / norm);
    }

    function seed(dbPath: string): { promptIds: Set<number> } {
      handle = openEmbeddingsDb(dbPath, 8);
      const promptIds = new Set<number>();
      for (let i = 0; i < 40; i += 1) {
        const origin = i % 3 === 0 ? 'prompt' : null;
        const rowid = handle.upsertChunk(makeChunk({ byteOffset: i * 100, text: `chunk ${i}`, role: origin ? 'user' : 'assistant', origin }));
        handle.upsertEmbedding(rowid, vectorFor(i), origin);
        if (origin) promptIds.add(rowid);
      }
      return { promptIds };
    }

    it('matches the exact top 10 and keeps prompt rows in the prompt leg', () => {
      const { promptIds } = seed(join(makeTmpDir(), 'embeddings.db'));

      expect(handle!.vectorIndexState()).toEqual({ kind: 'bit-ready' });
      const exact = handle!.searchVector(query, 10).map((row) => row.rowid);
      const twoStage = handle!.searchVectorTwoStage(query, { limit: 40, promptLimit: 10 });

      expect(twoStage.state).toBe('ready');
      if (twoStage.state !== 'ready') return;
      expect(twoStage.rows.slice(0, 10).map((row) => row.rowid)).toEqual(exact);
      expect(twoStage.promptRows.length).toBeGreaterThan(0);
      for (const row of twoStage.promptRows) {
        expect(row.origin).toBe('prompt');
        expect(promptIds.has(row.rowid)).toBe(true);
      }
    });

    it('drops a candidate that has no int8 row', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      seed(dbPath);
      handle!.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        raw.prepare('DELETE FROM chunk_vec_i8 WHERE rowid = 1').run();
      } finally {
        raw.close();
      }
      handle = openEmbeddingsDb(dbPath, 8);

      const result = handle.searchVectorTwoStage(vectorFor(0), { limit: 40, promptLimit: 40 });

      expect(result.state === 'ready' && result.rows.map((row) => row.rowid)).not.toContain(1);
      expect(result.state === 'ready' && result.rows).toHaveLength(39);
    });

    it('returns building while the bit backfill is incomplete', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      seed(dbPath);
      handle!.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        raw.prepare(`UPDATE db_config SET value = '40' WHERE key = 'upgrade_v3_bit_until'`).run();
        raw.prepare(`UPDATE db_config SET value = '13' WHERE key = 'upgrade_v3_bit_cursor'`).run();
      } finally {
        raw.close();
      }
      handle = openEmbeddingsDb(dbPath, 8);

      expect(handle.searchVectorTwoStage(vectorFor(0), { limit: 40, promptLimit: 10 })).toEqual({ state: 'building', progressPercent: 32 });
    });
  });

  describe('index upgrade steps (PAN-5850 WI-4)', () => {
    /** Reopen `dbPath` as if it had just migrated from v2: every existing row awaits both backfills. */
    function resetUpgradeState(dbPath: string): void {
      handle?.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        const { maxRowid } = raw.prepare('SELECT coalesce(max(rowid), 0) AS maxRowid FROM chunks').get() as { maxRowid: number };
        const set = raw.prepare('INSERT OR REPLACE INTO db_config(key, value) VALUES (?, ?)');
        set.run('upgrade_v3_origin_until', String(maxRowid));
        set.run('upgrade_v3_origin_cursor', '0');
        set.run('upgrade_v3_bit_until', String(maxRowid));
        set.run('upgrade_v3_bit_cursor', '0');
      } finally {
        raw.close();
      }
      handle = openEmbeddingsDb(dbPath, 8);
    }

    function runToDone(step: () => { done: boolean }): void {
      for (let i = 0; i < 100; i += 1) if (step().done) return;
      throw new Error('upgrade step never finished');
    }

    function origins(dbPath: string): Record<string, string | null> {
      const raw = openRawDb(dbPath);
      try {
        return Object.fromEntries((raw.prepare('SELECT text, origin FROM chunks ORDER BY rowid').all() as Array<{ text: string; origin: string | null }>)
          .map((row) => [row.text, row.origin]));
      } finally {
        raw.close();
      }
    }

    it('backfills origins: injected, prompt, subagent injected, assistant untouched', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.upsertChunk(makeChunk({ byteOffset: 0, role: 'user', text: '<task-notification>done</task-notification>' }));
      handle.upsertChunk(makeChunk({ byteOffset: 100, role: 'user', text: 'Fix the slow session start' }));
      handle.upsertChunk(makeChunk({ sessionId: 'agent-1', parentSessionId: 'parent', byteOffset: 0, role: 'user', text: 'do the subtask' }));
      handle.upsertChunk(makeChunk({ byteOffset: 200, role: 'assistant', text: 'assistant reply' }));
      resetUpgradeState(dbPath);

      runToDone(() => handle!.backfillOriginBatch(3));

      expect(origins(dbPath)).toEqual({
        '<task-notification>done</task-notification>': 'injected',
        'Fix the slow session start': 'prompt',
        'do the subtask': 'injected',
        'assistant reply': null,
      });
      expect(handle!.backfillOriginBatch()).toEqual({ done: true, processed: 0 });
    });

    it('carries a kickoff origin to its continuation windows across batches', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const words = Array.from({ length: 1_190 }, (_, i) => `w${i}`).join(' ');
      const kickoff = `Please read /home/me/proj/.overdeck/agents/agent-pan-1/kickoff.md and then ${words}`;
      const windows = splitTextIntoWindows(kickoff);
      expect(windows).toHaveLength(3);
      windows.forEach((window, index) => {
        handle!.upsertChunk(makeChunk({
          byteOffset: 10 + index, role: 'user', ts: '2026-12-02T00:00:00.000Z', text: window.text, tokenCount: window.tokenCount,
        }));
      });
      resetUpgradeState(dbPath);

      runToDone(() => handle!.backfillOriginBatch(2));

      expect(Object.values(origins(dbPath))).toEqual(['injected', 'injected', 'injected']);
    });

    it('backfills the bit and int8 tables, skipping a row a live re-embed already wrote', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const rowids: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const origin = i === 4 ? 'prompt' : null;
        const rowid = handle.upsertChunk(makeChunk({ byteOffset: i * 10, role: origin ? 'user' : 'assistant', origin }));
        handle.upsertEmbedding(rowid, Float32Array.from({ length: 8 }, (_, j) => Math.sin(i + j)), origin);
        rowids.push(rowid);
      }
      handle.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        // Pre-v3 state: no bit or int8 rows, except one written by a live re-embed.
        raw.prepare('DELETE FROM chunks_vec_bit WHERE rowid != ?').run(rowids[7]!);
        raw.prepare('DELETE FROM chunk_vec_i8').run();
      } finally {
        raw.close();
      }
      resetUpgradeState(dbPath);
      runToDone(() => handle!.backfillOriginBatch());
      expect(handle!.vectorIndexState().kind).toBe('bit-building');

      runToDone(() => handle!.backfillBitBatch(7));

      expect(handle!.vectorIndexState()).toEqual({ kind: 'bit-ready' });
      handle!.close();
      handle = undefined;
      const check = openRawDb(dbPath);
      try {
        expect(check.prepare('SELECT count(*) AS count FROM chunks_vec_bit').get()).toEqual({ count: 30 });
        expect(check.prepare('SELECT count(*) AS count FROM chunk_vec_i8').get()).toEqual({ count: 30 });
        expect(check.prepare('SELECT rowid FROM chunks_vec_bit WHERE is_prompt = 1').all()).toEqual([{ rowid: rowids[4] }]);
      } finally {
        check.close();
      }
    });

    it('waits for the origin backfill before the bit backfill', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.upsertChunk(makeChunk({ role: 'user' }));
      resetUpgradeState(dbPath);

      expect(handle!.backfillBitBatch()).toEqual({ done: false, processed: 0 });
    });

    it('purges only the rows inside the ranges, from all four tables', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      const insert = (sessionId: string, byteOffset: number) => {
        const rowid = handle!.upsertChunk(makeChunk({ sessionId, byteOffset, text: `${sessionId} ${byteOffset}` }));
        handle!.upsertEmbedding(rowid, new Float32Array(8).fill(byteOffset / 1000 + 0.1), null);
      };
      for (const offset of [0, 100, 200, 300, 400]) insert('s', offset);
      insert('other', 100);

      const result = handle.purgeChunksInLineRanges('s', [[90, 210], [390, 400]]);

      expect(result).toEqual({ done: true, processed: 2 });
      handle.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        expect((raw.prepare('SELECT text FROM chunks ORDER BY rowid').all() as Array<{ text: string }>).map((row) => row.text))
          .toEqual(['s 0', 's 300', 's 400', 'other 100']);
        for (const table of ['chunks_vec', 'chunks_vec_bit', 'chunk_vec_i8']) {
          expect(raw.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 4 });
        }
      } finally {
        raw.close();
      }
    });

    it('purges 600 rows in default-size batches and logs each batch (implementation checkpoint)', () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      for (let i = 0; i < 600; i += 1) {
        const rowid = handle.upsertChunk(makeChunk({ byteOffset: i, text: `row ${i}` }));
        handle.upsertEmbedding(rowid, Float32Array.from({ length: 8 }, (_, j) => Math.cos(i + j)), null);
      }

      expect(handle.purgeChunksInLineRanges('session-abc', [[0, 600]])).toEqual({ done: true, processed: 600 });
      const batches = log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[conversation-search] purge batch:'));
      log.mockRestore();
      console.info(`purge checkpoint: ${batches.join(' | ')}`);
      expect(batches).toHaveLength(2);
      expect(handle.getStats().chunkCount).toBe(0);
    });

    it('lists files needing the per-file upgrade and marks them done', () => {
      const dbPath = join(makeTmpDir(), 'embeddings.db');
      handle = openEmbeddingsDb(dbPath, 8);
      handle.setCursor('/x/a.jsonl', 10);
      handle.setCursor('/x/b.jsonl', 10);
      handle.close();
      handle = undefined;
      const raw = openRawDb(dbPath);
      try {
        raw.prepare('UPDATE file_cursors SET upgrade_version = 0').run();
      } finally {
        raw.close();
      }
      handle = openEmbeddingsDb(dbPath, 8);

      expect(handle.listFilesNeedingUpgrade().sort()).toEqual(['/x/a.jsonl', '/x/b.jsonl']);
      handle.markFileUpgraded('/x/a.jsonl');
      expect(handle.listFilesNeedingUpgrade()).toEqual(['/x/b.jsonl']);
    });
  });

  describe('dimensionsForModel', () => {
    it('returns 1536 for text-embedding-3-small', () => {
      expect(dimensionsForModel('text-embedding-3-small')).toBe(1536);
    });

    it('returns 3072 for text-embedding-3-large', () => {
      expect(dimensionsForModel('text-embedding-3-large')).toBe(3072);
    });

    it('returns 1536 as default for unknown models', () => {
      expect(dimensionsForModel('some-future-model')).toBe(1536);
    });
  });
});
