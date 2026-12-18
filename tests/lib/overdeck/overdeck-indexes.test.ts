import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOverdeckDatabase } from '../../../scripts/create-overdeck-db.js';
import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { OVERDECK_PERFORMANCE_INDEX_NAMES } from '../../../src/lib/overdeck/performance-indexes.js';

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6436-indexes-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

function indexNames(db: SqliteDatabase): string[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>().map((row) => row.name);
}

function withFreshInitDb<T>(fn: (db: SqliteDatabase, dbPath: string) => T): T {
  const dbPath = join(testHome, 'init.db');
  createOverdeckDatabase({ dbPath });
  const db = openDatabase(dbPath);
  try {
    return fn(db, dbPath);
  } finally {
    db.close();
  }
}

describe('overdeck.db performance indexes (PAN-6436)', () => {
  it('creates every OVERDECK_PERFORMANCE_INDEX_NAMES index on a fresh DB built by createOverdeckDatabase', () => {
    withFreshInitDb((db) => {
      const names = indexNames(db);
      for (const name of OVERDECK_PERFORMANCE_INDEX_NAMES) expect(names).toContain(name);
    });
  });

  it('adds every index to a legacy DB through getOverdeckDatabase', () => {
    const dbPath = withFreshInitDb((db, path) => {
      for (const name of OVERDECK_PERFORMANCE_INDEX_NAMES) db.exec(`DROP INDEX \`${name}\``);
      const names = indexNames(db);
      for (const name of OVERDECK_PERFORMANCE_INDEX_NAMES) expect(names).not.toContain(name);
      return path;
    });

    const names = indexNames(getOverdeckDatabase(dbPath));
    closeOverdeckDatabase();
    for (const name of OVERDECK_PERFORMANCE_INDEX_NAMES) expect(names).toContain(name);
  });

  it('EXPLAIN QUERY PLAN picks the new indexes', () => {
    const cases: Array<[sql: string, params: unknown[], index: string]> = [
      [
        'SELECT * FROM conversations c WHERE c.tmux_session = ? AND c.archived_at IS NULL ORDER BY c.created_at DESC LIMIT 1',
        ['pane-1'],
        'conversations_tmux_session_idx',
      ],
      ["SELECT * FROM workspaces WHERE kind = 'issue' AND issue_id = ? AND is_archived = 0", ['PAN-1'], 'idx_workspace_issue_active'],
      ['DELETE FROM events WHERE timestamp < ?', [1], 'events_timestamp_idx'],
      ['SELECT * FROM events WHERE type = ? ORDER BY sequence DESC LIMIT ?', ['x', 10], 'events_type_seq_idx'],
      ['DELETE FROM event_idempotency WHERE created_at < ?', [1], 'event_idempotency_created_at_idx'],
    ];
    withFreshInitDb((db) => {
      for (const [sql, params, index] of cases) {
        const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>(...params)
          .map((row) => row.detail)
          .join('\n');
        expect(details, sql).toContain(index);
      }
    });
  });

  it('getSupervisedConversationByTmuxSession\'s lookup is two index seeks, never a conversations scan (PAN-6438)', () => {
    // The WHERE and ORDER BY of getSupervisedConversationByTmuxSession (src/lib/overdeck/conversations.ts).
    const sql = `SELECT c.id FROM conversations c
      WHERE c.archived_at IS NULL AND (c.tmux_session = ? OR (c.tmux_session IS NULL AND c.name = ?))
      ORDER BY (c.cleared_to_conv_id IS NULL) DESC, (c.status = 'active') DESC, c.created_at DESC, c.rowid DESC
      LIMIT 1`;
    withFreshInitDb((db) => {
      const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>('conv-x', 'x')
        .map((row) => row.detail)
        .join('\n');
      expect(details).toContain('conversations_tmux_session_idx');
      expect(details).toContain('conversations_name_unique');
      expect(details).not.toMatch(/SCAN c\b/);
    });
  });
});
