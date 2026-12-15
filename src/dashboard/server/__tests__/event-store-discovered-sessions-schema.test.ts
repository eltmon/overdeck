import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import {
  ensureDiscoveredSessionsSchema,
  findDiscoveredSessions,
  upsertDiscoveredSession,
} from '../../../lib/overdeck/discovered-sessions.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../lib/overdeck/infra.js';

let TEST_HOME: string;
let odb: OverdeckTestDb;

beforeEach(() => {
  TEST_HOME = join(tmpdir(), `pan-457-event-store-schema-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(TEST_HOME, { recursive: true });
  // setupOverdeckTestDb sets its own OVERDECK_HOME; we override afterwards
  // to match the event-store home so both dbs share the same home.
  odb = setupOverdeckTestDb();
  // odb already set OVERDECK_HOME to a temp dir; keep it.
});

afterEach(async () => {
  teardownOverdeckTestDb(odb);
  const { closeOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('event-store database startup schema', () => {
  it('opens the event-store database with events table and overdeck.db with discovered-session tables', async () => {
    // event-store now opens overdeck.db, so events and discovered-session tables
    // live in the same migrated database.
    const { openEventDb } = await import('../event-store.js');
    const eventDb = await openEventDb();
    const eventTables = eventDb
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'virtual')`)
      .all() as Array<{ name: string }>;
    const eventTableNames = eventTables.map((t) => t.name);
    expect(eventTableNames).toContain('events');
    expect(eventTableNames).toContain('discovered_sessions');

    // overdeck.db — should have discovered_sessions, sessions_fts, session_embeddings
    // ensureDiscoveredSessionsSchema() creates the FTS virtual tables (not in migration SQL).
    ensureDiscoveredSessionsSchema();
    const overdeckDb = odb.raw();
    const overdeckTables = overdeckDb
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'virtual')`)
      .all() as Array<{ name: string }>;
    const overdeckTableNames = overdeckTables.map((t) => t.name);
    expect(overdeckTableNames).toContain('discovered_sessions');
    expect(overdeckTableNames).toContain('sessions_fts');
    expect(overdeckTableNames).toContain('session_embeddings');

    const columns = overdeckDb.prepare(`PRAGMA table_info(discovered_sessions)`).all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('harness');
  });

  it('round-trips discovered session harness through the overdeck data layer', () => {
    const inserted = upsertDiscoveredSession({
      jsonlPath: '/sessions/ohmypi.jsonl',
      harness: 'ohmypi',
      sessionId: 'ohmypi-session',
      messageCount: 1,
    });

    expect(inserted.harness).toBe('ohmypi');
    expect(findDiscoveredSessions().find((session) => session.jsonlPath === '/sessions/ohmypi.jsonl')?.harness)
      .toBe('ohmypi');
  });

  it('top-ups existing overdeck databases with discovered session harness', () => {
    const dbPath = join(TEST_HOME, 'existing-overdeck.db');
    const seedDb = getOverdeckDatabase(dbPath);
    try {
      seedDb.exec(`
        -- Keep a complete existing database; only this column predates the upgrade.
        ALTER TABLE discovered_sessions DROP COLUMN harness;
        INSERT INTO discovered_sessions (jsonl_path, scanned_at)
        VALUES ('/legacy/existing.jsonl', 1782950400000);
      `);
      expect(seedDb.prepare('PRAGMA table_info(discovered_sessions)').all<{ name: string }>()
        .map(column => column.name)).not.toContain('harness');
    } finally {
      closeOverdeckDatabase();
    }

    const db = getOverdeckDatabase(dbPath);
    const row = db
      .prepare(`SELECT harness, scanned_at FROM discovered_sessions WHERE jsonl_path = ?`)
      .get('/legacy/existing.jsonl') as { harness: string; scanned_at: number };

    expect(row).toEqual({ harness: 'claude-code', scanned_at: 1782950400000 });
    closeOverdeckDatabase();
  });
});
