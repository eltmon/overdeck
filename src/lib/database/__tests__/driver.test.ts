import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyConnectionPragmas, createStatementCache, openDatabase, type SqliteDatabase } from '../driver.js';

function drainWarnings(): Promise<void> {
  return new Promise((resolve) => process.nextTick(resolve));
}

describe('SQLite driver adapter', () => {
  it('opens an in-memory database and supports exec/prepare/run/get/all/iterate/close', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');

      const insert = db.prepare('INSERT INTO items (name) VALUES (?)');
      const result = insert.run('first');
      expect(result.changes).toBe(1);
      expect(result.lastInsertRowid).toBe(1);

      expect(db.prepare('SELECT name FROM items WHERE id = ?').get(1)).toEqual({ name: 'first' });
      expect(db.prepare('SELECT name FROM items ORDER BY id').all()).toEqual([{ name: 'first' }]);
      expect([...db.prepare('SELECT name FROM items ORDER BY id').iterate()]).toEqual([{ name: 'first' }]);
    } finally {
      db.close();
    }
  });

  it('supports array positional bind parameters', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (name TEXT NOT NULL, value INTEGER NOT NULL)');

      db.prepare('INSERT INTO items (name, value) VALUES (?, ?)').run(['array-bind', 7]);

      expect(db.prepare('SELECT value FROM items WHERE name = ?').get(['array-bind'])).toEqual({ value: 7 });
    } finally {
      db.close();
    }
  });

  it('supports unprefixed object keys for named bind parameters', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (name TEXT NOT NULL, value INTEGER NOT NULL)');

      db.prepare('INSERT INTO items (name, value) VALUES (@name, @value)').run({ name: 'named-bind', value: 11 });

      expect(db.prepare('SELECT value FROM items WHERE name = @name').get({ name: 'named-bind' })).toEqual({ value: 11 });
    } finally {
      db.close();
    }
  });

  it('sets pragmas, reads simple pragma scalars, and returns pragma row sets', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
      db.pragma('journal_mode = WAL');
      db.pragma('user_version = 61');

      expect(db.pragma('user_version', { simple: true })).toBe(61);
      expect(db.pragma('user_version')).toEqual([{ user_version: 61 }]);
      expect(db.pragma('table_info(items)')).toEqual([
        expect.objectContaining({ name: 'id' }),
        expect.objectContaining({ name: 'name' }),
      ]);
    } finally {
      db.close();
    }
  });

  it('commits successful transactions and rolls back thrown transactions', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (name TEXT NOT NULL)');

      const insertCommitted = db.transaction(() => {
        db.prepare('INSERT INTO items (name) VALUES (?)').run('committed');
      });
      insertCommitted();

      const insertRolledBack = db.transaction(() => {
        db.prepare('INSERT INTO items (name) VALUES (?)').run('rolled-back');
        throw new Error('rollback');
      });
      expect(() => insertRolledBack()).toThrow('rollback');

      expect(db.prepare('SELECT name FROM items ORDER BY name').all()).toEqual([{ name: 'committed' }]);
    } finally {
      db.close();
    }
  });

  it('uses savepoints for nested transactions so an inner rollback can leave the outer committed', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE items (name TEXT NOT NULL)');

      const inner = db.transaction(() => {
        db.prepare('INSERT INTO items (name) VALUES (?)').run('inner');
        throw new Error('inner rollback');
      });
      const outer = db.transaction(() => {
        db.prepare('INSERT INTO items (name) VALUES (?)').run('outer-before');
        expect(() => inner()).toThrow('inner rollback');
        db.prepare('INSERT INTO items (name) VALUES (?)').run('outer-after');
      });

      outer();

      expect(db.prepare('SELECT name FROM items ORDER BY name').all()).toEqual([
        { name: 'outer-after' },
        { name: 'outer-before' },
      ]);
    } finally {
      db.close();
    }
  });

  it('rejects raw boolean binds instead of coercing them', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE flags (value INTEGER NOT NULL)');

      expect(() => db.prepare('INSERT INTO flags (value) VALUES (?)').run(true as never)).toThrow(
        'SQLite boolean bind values are not supported',
      );
    } finally {
      db.close();
    }
  });

  it('round-trips Float32Array data as a Uint8Array BLOB result', () => {
    const db = openDatabase(':memory:');
    try {
      db.exec('CREATE TABLE embeddings (embedding BLOB NOT NULL)');
      const values = new Float32Array([1.25, -2.5, 3.75]);
      const bytes = Buffer.from(values.buffer, values.byteOffset, values.byteLength);

      db.prepare('INSERT INTO embeddings (embedding) VALUES (?)').run(bytes);
      const row = db.prepare('SELECT embedding FROM embeddings').get() as { embedding: Uint8Array };

      expect(row.embedding).toBeInstanceOf(Uint8Array);
      const roundTripped = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, values.length);
      expect([...roundTripped]).toEqual([...values]);
    } finally {
      db.close();
    }
  });

  it('opens a file database read-only: SELECT succeeds and writes throw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-driver-test-'));
    const dbPath = join(dir, 'fixture.db');
    try {
      const setup = openDatabase(dbPath);
      setup.exec('CREATE TABLE items (name TEXT NOT NULL)');
      setup.prepare('INSERT INTO items (name) VALUES (?)').run('seed');
      setup.close();

      const db = openDatabase(dbPath, { readOnly: true });
      try {
        expect(db.prepare('SELECT name FROM items').get()).toEqual({ name: 'seed' });
        expect(() => db.exec('INSERT INTO items (name) VALUES (\'fail\')')).toThrow();
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('suppresses only SQLite ExperimentalWarning emissions', async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on('warning', onWarning);
    try {
      process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
      process.emitWarning('Some other experimental feature', 'ExperimentalWarning');
      await drainWarnings();

      expect(warnings.map((warning) => warning.message)).toEqual(['Some other experimental feature']);
    } finally {
      process.off('warning', onWarning);
    }
  });
});

describe('PAN-3674: busy_timeout', () => {
  it('applies a 5s busy_timeout to every connection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-driver-busy-'));
    try {
      const db = openDatabase(join(dir, 'test.db'));
      try {
        expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles prefixed (@, :, $) and unprefixed named parameters and drops extra unused object keys', () => {
    const db = openDatabase(':memory:');
    try {
      const stmt = db.prepare('SELECT @a AS a, :b AS b, $c AS c');
      expect(stmt.get({ a: 1, b: 2, c: 3, unused: 4 })).toEqual({ a: 1, b: 2, c: 3 });
      expect(stmt.get({ '@a': 5, ':b': 6, $c: 7, '@unused': 8 })).toEqual({ a: 5, b: 6, c: 7 });
    } finally {
      db.close();
    }
  });

  it('prefers @ over : over $ when one bare key matches several prefixes', () => {
    const db = openDatabase(':memory:');
    try {
      // node:sqlite rejects one name under two real prefixes, so each decoy sits in a
      // string literal ahead of the real placeholder; the preferred prefix still wins.
      expect(db.prepare("SELECT '$v' AS lit, :v AS c").get({ v: 4 })).toEqual({ lit: '$v', c: 4 });
      expect(db.prepare("SELECT ':w' AS lit, @w AS a").get({ w: 9 })).toEqual({ lit: ':w', a: 9 });
    } finally {
      db.close();
    }
  });

  it('matches whole placeholder names only', () => {
    const db = openDatabase(':memory:');
    try {
      expect(db.prepare('SELECT @id2 AS second, @id AS first').get({ id: 1, id2: 2 })).toEqual({ second: 2, first: 1 });
      // A prefixed key whose name is only a prefix of a placeholder is dropped, not bound.
      expect(db.prepare('SELECT @id2 AS second').get({ '@id': 1, id2: 2 })).toEqual({ second: 2 });
    } finally {
      db.close();
    }
  });

  it('binds numeric named parameters', () => {
    const db = openDatabase(':memory:');
    try {
      const stmt = db.prepare('SELECT :1 AS value');
      expect(stmt.get({ ':1': 42 })).toEqual({ value: 42 });
      expect(stmt.get({ '1': 42 })).toEqual({ value: 42 });
    } finally {
      db.close();
    }
  });

  it('drops every key of a record bound to SQL with no named placeholders', () => {
    const db = openDatabase(':memory:');
    try {
      expect(db.prepare('SELECT 1 AS one').get({ stray: 5 })).toEqual({ one: 1 });
    } finally {
      db.close();
    }
  });

  it('passes positional-only queries directly without mutating caller arrays', () => {
    const db = openDatabase(':memory:');
    try {
      const params = ['x', 2];
      expect(db.prepare('SELECT ? AS a, ? AS b').get(params)).toEqual({ a: 'x', b: 2 });
      expect(params).toEqual(['x', 2]);
      expect(db.prepare('SELECT ? AS a, ? AS b').get('y', 3)).toEqual({ a: 'y', b: 3 });
      const record = { n: 8 };
      expect(db.prepare('SELECT @n AS n').get(record)).toEqual({ n: 8 });
      expect(record).toEqual({ n: 8 });
    } finally {
      db.close();
    }
  });

  it('applyConnectionPragmas sets auto_vacuum before WAL on a fresh file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-6436-driver-pragmas-'));
    const db = openDatabase(join(dir, 'fresh.db'));
    try {
      applyConnectionPragmas(db, { foreignKeys: true, cacheSizeKiB: 1_000, mmapSizeBytes: 0, incrementalAutoVacuum: true });
      expect(db.pragma('auto_vacuum', { simple: true })).toBe(2);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('synchronous', { simple: true })).toBe(1);
      expect(db.pragma('journal_size_limit', { simple: true })).toBe(67_108_864);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('cache_size', { simple: true })).toBe(-1_000);
      expect(db.pragma('temp_store', { simple: true })).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createStatementCache returns the same statement object for the same SQL and evicts the oldest entry at max', () => {
    const db = openDatabase(':memory:');
    try {
      const prepare = createStatementCache(db, 2);
      const a = prepare('SELECT 1');
      expect(prepare('SELECT 1')).toBe(a);
      const b = prepare('SELECT 2');
      prepare('SELECT 3');
      expect(prepare('SELECT 2')).toBe(b);
      expect(prepare('SELECT 1')).not.toBe(a);
    } finally {
      db.close();
    }
  });
});

describe('PAN-7044: transaction lock mode', () => {
  let dir: string;
  let db: SqliteDatabase;
  let other: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pan-7044-driver-'));
    db = openDatabase(join(dir, 'test.db'));
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE items (name TEXT NOT NULL)');
    other = openDatabase(join(dir, 'test.db'));
    other.pragma('busy_timeout = 0');
  });

  afterEach(() => {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const count = () => db.prepare('SELECT COUNT(*) AS n FROM items').get<{ n: number }>()!.n;
  const otherWrites = () => other.exec("INSERT INTO items (name) VALUES ('other')");

  it('reserves the writer before the first read by default, so a read-then-write transaction commits', () => {
    db.transaction(() => {
      expect(count()).toBe(0);
      expect(otherWrites).toThrow(/locked/i);
      db.prepare("INSERT INTO items (name) VALUES ('mine')").run();
    })();
    otherWrites();
    expect(count()).toBe(2);
  });

  it("leaves the writer free in 'deferred' mode and reads one snapshot", () => {
    const seen = db.transaction(() => {
      const before = count();
      otherWrites();
      return [before, count()];
    }, 'deferred')();
    expect(seen).toEqual([0, 0]);
    expect(count()).toBe(1);
  });

  it('keeps the outer mode for a nested call', () => {
    db.transaction(() => {
      db.transaction(() => count())();
      otherWrites();
    }, 'deferred')();
    expect(count()).toBe(1);
  });
});
