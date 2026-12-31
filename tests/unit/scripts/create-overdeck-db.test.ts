import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import { LEGACY_DB_FILENAME } from '../../../src/lib/legacy-names.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import {
  createOverdeckDatabase,
  getOverdeckDatabasePath,
  OVERDECK_MIGRATION_PATH,
  OVERDECK_TABLE_COUNT,
} from '../../../scripts/create-overdeck-db.js';

const previousHome = process.env.OVERDECK_HOME;
let tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pan-overdeck-db-'));
  tempDirs.push(dir);
  return dir;
}

function tableNames(db: SqliteDatabase): string[] {
  return db
    .prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `)
    .all<{ name: string }>()
    .map((row) => row.name);
}

/** A creation that fails at its last statement, after every table was made. */
function cutOffCreation(dir: string): string {
  const migrationPath = join(dir, 'broken.sql');
  writeFileSync(migrationPath, `${readFileSync(OVERDECK_MIGRATION_PATH, 'utf8')}\n--> statement-breakpoint\nNOT SQL;`);
  const dbPath = join(dir, 'overdeck.db');
  expect(() => createOverdeckDatabase({ dbPath, migrationPath })).toThrow(/syntax error/i);
  return dbPath;
}

afterEach(() => {
  closeOverdeckDatabase();
  process.env.OVERDECK_HOME = previousHome;
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('createOverdeckDatabase', () => {
  it('creates a fresh empty overdeck.db from the locked Drizzle schema', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'overdeck.db');

    const result = createOverdeckDatabase({ dbPath });
    expect(result).toEqual({ dbPath, tableCount: OVERDECK_TABLE_COUNT });

    const db = openDatabase(dbPath);
    try {
      const tables = tableNames(db);
      expect(tables).toHaveLength(OVERDECK_TABLE_COUNT);
      const reviewStatusColumns = db.prepare('PRAGMA table_info(review_status)').all<{ name: string }>();
      expect(reviewStatusColumns.map((column) => column.name)).toContain('retired_at');

      for (const tableName of tables) {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM "${tableName}"`).get<{ count: number }>();
        expect(row?.count).toBe(0);
      }
    } finally {
      db.close();
    }
  });

  it('a fresh overdeck.db has auto_vacuum = 2 (PAN-6436)', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'overdeck.db');

    expect(createOverdeckDatabase({ dbPath })).toEqual({ dbPath, tableCount: OVERDECK_TABLE_COUNT });

    const db = openDatabase(dbPath);
    try {
      expect(db.pragma('auto_vacuum', { simple: true })).toBe(2);
      expect(tableNames(db)).toHaveLength(OVERDECK_TABLE_COUNT);
    } finally {
      db.close();
    }
  });

  it('leaves no table when a statement fails', () => {
    const dbPath = cutOffCreation(makeTempDir());

    const db = openDatabase(dbPath);
    try {
      expect(tableNames(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('a creation that was cut off is completed by the next open', () => {
    const home = makeTempDir();
    process.env.OVERDECK_HOME = home;
    cutOffCreation(home);

    const tables = tableNames(getOverdeckDatabase());

    expect(tables).toContain('events');
    expect(tables).toContain('flywheel_substrate_bugs');
  });

  it('enforces foreign keys when PRAGMA foreign_keys=ON', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'overdeck.db');
    createOverdeckDatabase({ dbPath });

    const db = openDatabase(dbPath);
    try {
      db.exec('PRAGMA foreign_keys = ON');

      expect(() =>
        db.prepare(`
          INSERT INTO agents (
            id,
            issue_id,
            role,
            status,
            workspace,
            harness,
            model,
            updated_at
          )
          VALUES ('agent-missing-parent', 'PAN-MISSING', 'work', 'running', '/tmp/workspace', 'codex', 'gpt-5', 0)
        `).run(),
      ).toThrow(/FOREIGN KEY constraint failed/i);
    } finally {
      db.close();
    }
  });

  it('defaults to overdeck.db without modifying the legacy database file', () => {
    const home = makeTempDir();
    process.env.OVERDECK_HOME = home;
    const overdeckDbPath = join(home, LEGACY_DB_FILENAME);
    writeFileSync(overdeckDbPath, 'legacy database bytes');
    const before = readFileSync(overdeckDbPath, 'utf8');

    const result = createOverdeckDatabase();

    expect(result.dbPath).toBe(getOverdeckDatabasePath());
    expect(readFileSync(overdeckDbPath, 'utf8')).toBe(before);
  });
});
