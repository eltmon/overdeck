import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import {
  closeOverdeckDatabase,
  Db,
  getOverdeckDatabase,
  makeDbLive,
  overdeckEvents,
} from '../../../src/lib/overdeck/infra.js';

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6436-pragmas-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

function pragma(db: SqliteDatabase, name: string): unknown {
  return db.pragma(name, { simple: true });
}

describe('overdeck.db connection PRAGMAs (PAN-6436)', () => {
  it('getOverdeckDatabase on a fresh file sets the writable main-thread PRAGMAs', () => {
    const db = getOverdeckDatabase(join(testHome, 'fresh.db'));
    expect(pragma(db, 'auto_vacuum')).toBe(2);
    expect(pragma(db, 'journal_mode')).toBe('wal');
    expect(pragma(db, 'synchronous')).toBe(1);
    expect(pragma(db, 'foreign_keys')).toBe(1);
    expect(pragma(db, 'journal_size_limit')).toBe(67_108_864);
    expect(pragma(db, 'cache_size')).toBe(-64_000);
    expect(pragma(db, 'temp_store')).toBe(2);
  });

  it('getOverdeckDatabase on a populated auto_vacuum=0 file leaves auto_vacuum=0', () => {
    const dbPath = join(testHome, 'legacy.db');
    const seed = openDatabase(dbPath);
    seed.exec('CREATE TABLE legacy_seed (id INTEGER PRIMARY KEY)');
    expect(pragma(seed, 'auto_vacuum')).toBe(0);
    seed.close();

    const db = getOverdeckDatabase(dbPath);
    expect(pragma(db, 'auto_vacuum')).toBe(0);
    expect(pragma(db, 'journal_mode')).toBe('wal');
  });

  it('read-only open sets query_only=1 and cache_size=-32000', () => {
    const dbPath = join(testHome, 'readonly.db');
    getOverdeckDatabase(dbPath);
    closeOverdeckDatabase();

    const db = getOverdeckDatabase(dbPath, { readOnly: true });
    expect(pragma(db, 'query_only')).toBe(1);
    expect(pragma(db, 'cache_size')).toBe(-32_000);
    expect(pragma(db, 'temp_store')).toBe(2);
    expect(pragma(db, 'foreign_keys')).toBe(1);
  });

  it('makeDbLive sets the writable PRAGMAs and reuses prepared Drizzle statements', async () => {
    const dbPath = join(testHome, 'live.db');
    getOverdeckDatabase(dbPath);
    closeOverdeckDatabase();

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { raw, q } = yield* Db;
          const pragmas = {
            journal_mode: pragma(raw, 'journal_mode'),
            synchronous: pragma(raw, 'synchronous'),
            journal_size_limit: pragma(raw, 'journal_size_limit'),
            cache_size: pragma(raw, 'cache_size'),
          };
          const prepareSpy = vi.spyOn(raw, 'prepare');
          yield* Effect.promise(() => q.select().from(overdeckEvents));
          yield* Effect.promise(() => q.select().from(overdeckEvents));
          return { pragmas, prepareCalls: prepareSpy.mock.calls.length };
        }),
      ).pipe(Effect.provide(makeDbLive(dbPath))),
    );

    expect(result.pragmas).toEqual({
      journal_mode: 'wal',
      synchronous: 1,
      journal_size_limit: 67_108_864,
      cache_size: -64_000,
    });
    expect(result.prepareCalls).toBe(1);
  });
});
