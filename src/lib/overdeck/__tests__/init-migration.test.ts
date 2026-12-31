import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import { applyOverdeckInitMigration } from '../init-migration.js';

let dir: string | undefined;
const connections: SqliteDatabase[] = [];

function open(dbPath: string): SqliteDatabase {
  const db = openDatabase(dbPath);
  connections.push(db);
  return db;
}

afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('applyOverdeckInitMigration', () => {
  it('takes no lock when the tables are there', () => {
    dir = mkdtempSync(join(tmpdir(), 'pan-init-migration-'));
    const dbPath = join(dir, 'overdeck.db');
    expect(applyOverdeckInitMigration(open(dbPath))).toBe(true);

    const writer = open(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    const reader = open(dbPath);
    // Without this a lock wait would only make the test slow, not red.
    reader.exec('PRAGMA busy_timeout = 0');

    expect(applyOverdeckInitMigration(reader)).toBe(false);
  });
});
