/**
 * PAN-1990: projects/workspaces/project_targets/pinned_docs are added to
 * overdeck.db via the idempotent runtime top-up in src/lib/overdeck/infra.ts
 * (ensureWorkspaceTablesSync), not a Drizzle migration — see the same pattern
 * for release_sets (PAN-399) and uat_generation_repos (PAN-3093). These tests
 * cover the schema-level invariants the src/lib/workspaces/ writer.test.ts /
 * resolver.test.ts suites exercise only indirectly through the JS API.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';

let odb: OverdeckTestDb;

beforeEach(() => {
  odb = setupOverdeckTestDb();
}, 20_000); // The first setup builds a database on disk, which is slow on a busy machine.

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('workspace tables top-up (PAN-1990)', () => {
  it('creates all four new tables and the workspace_id column on conversations', () => {
    const db = odb.raw();

    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('projects', 'workspaces', 'project_targets', 'pinned_docs')
      ORDER BY name
    `).all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual(['pinned_docs', 'project_targets', 'projects', 'workspaces']);

    const conversationColumns = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>;
    expect(conversationColumns.map((c) => c.name)).toContain('workspace_id');

  });

  it('rejects a workspace kind outside main/issue/scratch via the CHECK constraint', () => {
    const db = odb.raw();
    db.prepare(`
      INSERT INTO projects (id, name, primary_path, created_at, last_accessed_at)
      VALUES ('proj-1', 'overdeck', '/repo/overdeck', 1, 1)
    `).run();

    expect(() => db.prepare(`
      INSERT INTO workspaces (id, project_id, kind, name, path, created_at, last_accessed_at)
      VALUES ('ws-1', 'proj-1', 'bogus', 'test', '/repo/overdeck', 1, 1)
    `).run()).toThrow();
  });

  it('the partial unique index rejects a second is_primary=1 row for the same project', () => {
    const db = odb.raw();
    db.prepare(`
      INSERT INTO projects (id, name, primary_path, created_at, last_accessed_at)
      VALUES ('proj-1', 'overdeck', '/repo/overdeck', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO project_targets (project_id, path, is_primary, created_at, last_used_at)
      VALUES ('proj-1', '/repo/overdeck', 1, 1, 1)
    `).run();

    expect(() => db.prepare(`
      INSERT INTO project_targets (project_id, path, is_primary, created_at, last_used_at)
      VALUES ('proj-1', '/repo/overdeck-secondary', 1, 2, 2)
    `).run()).toThrow();

    expect(() => db.prepare(`
      INSERT INTO project_targets (project_id, path, is_primary, created_at, last_used_at)
      VALUES ('proj-1', '/repo/overdeck-secondary', 0, 2, 2)
    `).run()).not.toThrow();
  });

  it('re-running the top-up against an already-migrated db is a no-op (idempotent)', () => {
    const db = odb.raw();
    // getOverdeckDatabase() already ran the top-up once when odb.raw() first
    // opened the db; calling it again for the same path must not throw.
    expect(() => odb.raw()).not.toThrow();
    const tables = db.prepare(`
      SELECT COUNT(*) as c FROM sqlite_master
      WHERE type = 'table' AND name IN ('projects', 'workspaces', 'project_targets', 'pinned_docs')
    `).get() as { c: number };
    expect(tables.c).toBe(4);
  });

  it('adds an origin column to workspaces (PAN-5233)', () => {
    const db = odb.raw();
    const columns = db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toContain('origin');
  });

  it('adds created_by to an old database and keeps its rows without a creator (PAN-7582)', () => {
    const db = odb.raw();
    const columnsOf = (raw: typeof db) => (raw.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columnsOf(db)).toContain('created_by');
    db.exec('ALTER TABLE workspaces DROP COLUMN created_by');
    db.prepare(`
      INSERT INTO projects (id, name, primary_path, created_at, last_accessed_at)
      VALUES ('proj-1', 'overdeck', '/repo/overdeck', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO workspaces (id, project_id, kind, name, path, created_at, last_accessed_at)
      VALUES ('ws-old', 'proj-1', 'issue', 'feature-pan-1', '/repo/feature-pan-1', 1, 1)
    `).run();

    closeOverdeckDatabase();
    const reopened = odb.raw();
    expect(columnsOf(reopened)).toContain('created_by');
    expect(reopened.prepare('SELECT id, created_by FROM workspaces').all()).toEqual([{ id: 'ws-old', created_by: null }]);
  });

  it('backfills origin for existing NULL-origin rows on reopen (PAN-5233)', () => {
    const db = odb.raw();
    db.prepare(`
      INSERT INTO projects (id, name, primary_path, created_at, last_accessed_at)
      VALUES ('proj-1', 'overdeck', '/repo/overdeck', 1, 1)
    `).run();

    const rows: Array<[string, string, string]> = [
      ['ws-issue', 'issue', 'feature-pan-1'],
      ['ws-main', 'main', 'main'],
      ['ws-vault-1', 'scratch', 'vault-0978a29e'],
      ['ws-vault-2', 'scratch', 'vault-0978a29e-2'],
      ['ws-scratch-smoke', 'scratch', 'qwen-smoke'],
      ['ws-scratch-notahex', 'scratch', 'vault-notahex1'],
    ];
    for (const [id, kind, name] of rows) {
      db.prepare(`
        INSERT INTO workspaces (id, project_id, kind, name, path, created_at, last_accessed_at)
        VALUES (?, 'proj-1', ?, ?, '/repo/' || ?, 1, 1)
      `).run(id, kind, name, name);
    }

    // Force the schema top-up to re-run, the way every real process does on
    // its first open of an existing db.
    closeOverdeckDatabase();
    const reopened = odb.raw();

    const origins = reopened.prepare(`
      SELECT id, origin FROM workspaces WHERE id IN (?, ?, ?, ?, ?, ?)
    `).all('ws-issue', 'ws-main', 'ws-vault-1', 'ws-vault-2', 'ws-scratch-smoke', 'ws-scratch-notahex') as Array<{ id: string; origin: string }>;
    const byId = Object.fromEntries(origins.map((row) => [row.id, row.origin]));
    expect(byId).toEqual({
      'ws-issue': 'pipeline',
      'ws-main': 'operator',
      'ws-vault-1': 'vault',
      'ws-vault-2': 'vault',
      'ws-scratch-smoke': 'operator',
      'ws-scratch-notahex': 'operator',
    });

    const nullCount = reopened.prepare('SELECT count(*) as c FROM workspaces WHERE origin IS NULL').get() as { c: number };
    expect(nullCount.c).toBe(0);
  });
});
