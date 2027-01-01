/**
 * PAN-6230 FR-2 (W18): the overdeck.db + projects.yaml step of a key rename.
 * A temp home holds a fully migrated overdeck.db seeded with one row per key
 * column (PRD section 6.B) under the old key; nothing touches ~/.overdeck.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOverdeckDatabase } from '../../../../scripts/create-overdeck-db.js';
import { openDatabase, type SqliteDatabase } from '../../../../src/lib/database/driver.js';
import { dbRenameStep, PROJECT_KEY_COLUMNS } from '../../../../src/lib/overdeck/project-key-rename.js';
import { registryRewrite, type RegistryRewrite } from '../../../../src/lib/projects/rename-key/registry.js';
import type { RenameKeyContext } from '../../../../src/lib/projects/rename-key/types.js';

const OLD = 'old-key';
const NEW = 'new-key';
let home: string;
let dbPath: string;

/** Columns whose CHECK or filter needs a specific value. */
const FIXED: Record<string, Record<string, string>> = {
  workspaces: { kind: 'main' },
  pinned_docs: { scope: 'project' },
  browser_profiles: { owner_kind: 'project' },
  browser_profile_bindings: { scope_kind: 'project' },
};

const SEEN_DDL = 'CREATE TABLE IF NOT EXISTS `project_seen` (`person` text NOT NULL, `project_key` text NOT NULL, `looked_at` integer NOT NULL, `seen_to` integer NOT NULL, `before_at` integer, `before_to` integer, PRIMARY KEY (`person`, `project_key`))';

const LAZY_DDL = [
  'CREATE TABLE IF NOT EXISTS `project_personal` (`project_key` text PRIMARY KEY NOT NULL, `starred_at` integer, `last_used_at` integer, `asleep_at` integer)',
  'CREATE TABLE IF NOT EXISTS `project_tags` (`project_key` text NOT NULL, `tag` text NOT NULL COLLATE NOCASE, PRIMARY KEY (`project_key`, `tag`))',
  'CREATE TABLE IF NOT EXISTS `browser_history` (`entry_id` text PRIMARY KEY NOT NULL, `project_key` text, `profile_id` text NOT NULL, `url` text NOT NULL, `title` text NOT NULL DEFAULT \'\', `visit_count` integer NOT NULL DEFAULT 1, `last_visited_at` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `browser_profiles` (`profile_id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `kind` text NOT NULL, `owner_kind` text, `owner_ref` text, `source_json` text, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `browser_profile_bindings` (`scope_kind` text NOT NULL, `scope_ref` text NOT NULL, `profile_id` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`scope_kind`, `scope_ref`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_projects` (`bot_id` text NOT NULL, `project_key` text NOT NULL, `host_local` integer NOT NULL, PRIMARY KEY (`bot_id`, `project_key`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_chats` (`id` text PRIMARY KEY NOT NULL, `project_key` text, `host_local` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_memory` (`id` text PRIMARY KEY NOT NULL, `project_key` text, `host_local` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_items` (`id` text PRIMARY KEY NOT NULL, `project_key` text, `host_local` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_work` (`id` text PRIMARY KEY NOT NULL, `project_key` text, `host_local` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_rules` (`id` text PRIMARY KEY NOT NULL, `project_key` text, `host_local` integer NOT NULL)',
  ...['managed_bot_accounts', 'managed_bot_tool_grants', 'managed_bot_suggestions', 'managed_bot_next_steps', 'managed_bot_tidy_changes', 'managed_bot_tidy_seen'].map((table) => `CREATE TABLE IF NOT EXISTS \`${table}\` (\`id\` text PRIMARY KEY NOT NULL, \`project_key\` text)`),
  SEEN_DDL,
];

interface ColumnInfo { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }
interface ForeignKey { table: string; from: string; to: string }

/** Insert one row, filling NOT NULL columns and seeding any missing foreign-key parent first. */
function seedRow(db: SqliteDatabase, table: string, values: Record<string, unknown>): void {
  for (const fk of db.prepare(`PRAGMA foreign_key_list(\`${table}\`)`).all<ForeignKey>()) {
    const value = values[fk.from];
    if (value === undefined || value === null) continue;
    const present = db.prepare(`SELECT 1 FROM \`${fk.table}\` WHERE \`${fk.to}\` = ?`).get(value as string);
    if (!present) seedRow(db, fk.table, { [fk.to]: value });
  }
  const row: Record<string, unknown> = { ...(FIXED[table] ?? {}), ...values };
  for (const column of db.prepare(`PRAGMA table_info(\`${table}\`)`).all<ColumnInfo>()) {
    if (column.name in row) continue;
    if (column.notnull === 1 && column.dflt_value === null && !(column.pk === 1 && /int/i.test(column.type))) {
      row[column.name] = /int|real|num/i.test(column.type) ? 1 : `${table}-${column.name}`;
    }
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO \`${table}\` (${names.map((n) => `\`${n}\``).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...(names.map((n) => row[n]) as string[]));
}

function seedAll(key: string): void {
  const db = openDatabase(dbPath);
  try {
    // One commit: a disk sync for each row takes seconds on a busy disk.
    db.exec('BEGIN');
    for (const ddl of LAZY_DDL) db.exec(ddl);
    seedRow(db, 'projects', { id: key, primary_path: `/p/${key}` });
    for (const column of PROJECT_KEY_COLUMNS) {
      if (column.table === 'projects') continue;
      seedRow(db, column.table, { [column.column]: key });
    }
    db.prepare('INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)').run('ci', 1, JSON.stringify({ projectKey: OLD }));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function keyCounts(key: string): Record<string, number> {
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    return Object.fromEntries(PROJECT_KEY_COLUMNS.map((c) => [
      `${c.table}.${c.column}`,
      Number(db.prepare(`SELECT COUNT(*) AS n FROM \`${c.table}\` WHERE \`${c.column}\` = ?`).get<{ n: number }>(key)?.n ?? 0),
    ]));
  } finally {
    db.close();
  }
}

function readDb<T>(sql: string): T[] {
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all<T & Record<string, unknown>>() as T[];
  } finally {
    db.close();
  }
}

const REGISTRY = `# Overdeck project registry
projects:
  first:
    name: First
    path: /p/first
  ${OLD}:
    name: overdeck # the display name stays
    path: /p/overdeck
  last:
    name: Last
    path: /p/last
    issue_prefix: LST
`;

function ctx(over: Partial<RenameKeyContext> = {}): RenameKeyContext {
  return { oldKey: OLD, newKey: NEW, overdeckHome: home, resume: false, ...over };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-db-'));
  dbPath = join(home, 'overdeck.db');
  createOverdeckDatabase({ dbPath });
  writeFileSync(join(home, 'projects.yaml'), REGISTRY, 'utf-8');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('dbRenameStep (PAN-6230 W18)', () => {
  it('moves every key column to the new key, keeps foreign keys valid and leaves events alone', async () => {
    seedAll(OLD);
    const step = dbRenameStep(registryRewrite(ctx()));
    const preflight = await step.preflight(ctx());
    expect(preflight.refusal).toBeUndefined();
    expect(preflight.count).toBe(PROJECT_KEY_COLUMNS.length);

    await step.apply(ctx());

    expect(Object.values(keyCounts(OLD)).every((n) => n === 0)).toBe(true);
    expect(Object.values(keyCounts(NEW)).every((n) => n === 1)).toBe(true);
    expect(readDb('PRAGMA foreign_key_check')).toEqual([]);
    expect(readDb<{ payload: string }>('SELECT payload FROM events').map((row) => row.payload)).toEqual([JSON.stringify({ projectKey: OLD })]);
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toContain(`${NEW}:`);

    // A second run (resume mode) changes nothing.
    const yaml = readFileSync(join(home, 'projects.yaml'), 'utf-8');
    await step.apply(ctx({ resume: true }));
    expect(Object.values(keyCounts(NEW)).every((n) => n === 1)).toBe(true);
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toBe(yaml);
  });

  it('moves the star and the last use of a project, and skips the table while no project has one (PAN-7679)', async () => {
    const step = dbRenameStep(registryRewrite(ctx()));
    const starless = openDatabase(dbPath);
    try {
      seedRow(starless, 'projects', { id: OLD, primary_path: '/p/overdeck' });
      expect((await step.preflight(ctx())).refusal).toBeUndefined();
      starless.exec(LAZY_DDL[0]!);
      starless.prepare('INSERT INTO project_personal VALUES (?, ?, ?, ?)').run(OLD, 11, 22, 33);
    } finally {
      starless.close();
    }
    await step.apply(ctx());
    expect(readDb('SELECT * FROM project_personal')).toEqual([{ project_key: NEW, starred_at: 11, last_used_at: 22, asleep_at: 33 }]);
  });

  it('tags move, and rows of the new key refuse the rename (PAN-7684)', async () => {
    const db = openDatabase(dbPath);
    try {
      seedRow(db, 'projects', { id: OLD, primary_path: '/p/overdeck' });
      db.exec(LAZY_DDL[1]!);
      for (const [key, tag] of [[OLD, 'Payments'], [OLD, 'urgent'], ['first', 'Payments']]) {
        db.prepare('INSERT INTO project_tags VALUES (?, ?)').run(key!, tag!);
      }
    } finally {
      db.close();
    }
    const step = dbRenameStep(registryRewrite(ctx()));
    await step.apply(ctx());
    expect(readDb('SELECT * FROM project_tags ORDER BY project_key, tag')).toEqual([
      { project_key: 'first', tag: 'Payments' }, { project_key: NEW, tag: 'Payments' }, { project_key: NEW, tag: 'urgent' },
    ]);
    expect((await step.preflight(ctx({ oldKey: 'first' }))).refusal).toContain(`project_tags.project_key already has rows for "${NEW}"`);
  });

  it('moves each person\'s last look with its times (PAN-7685)', async () => {
    const db = openDatabase(dbPath);
    try {
      db.exec(SEEN_DDL);
      const insert = db.prepare('INSERT INTO project_seen VALUES (?, ?, ?, ?, ?, ?)');
      insert.run('operator', OLD, 40, 30, 20, 10);
      insert.run('member:u1', OLD, 41, 31, null, null);
      insert.run('operator', 'first', 1, 1, null, null);
    } finally {
      db.close();
    }
    await dbRenameStep(registryRewrite(ctx())).apply(ctx());
    expect(readDb('SELECT * FROM project_seen ORDER BY looked_at')).toEqual([
      { person: 'operator', project_key: 'first', looked_at: 1, seen_to: 1, before_at: null, before_to: null },
      { person: 'operator', project_key: NEW, looked_at: 40, seen_to: 30, before_at: 20, before_to: 10 },
      { person: 'member:u1', project_key: NEW, looked_at: 41, seen_to: 31, before_at: null, before_to: null },
    ]);
  });

  it('rolls every row back and leaves projects.yaml unchanged when the registry write throws', async () => {
    seedAll(OLD);
    const failing: RegistryRewrite = { write: async () => { throw new Error('disk full'); }, restore: async () => {} };
    await expect(dbRenameStep(failing).apply(ctx())).rejects.toThrow('disk full');
    expect(Object.values(keyCounts(OLD)).every((n) => n === 1)).toBe(true);
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toBe(REGISTRY);
  });

  it('refuses in preflight when projects.id already holds the new key, naming the row', async () => {
    seedAll(OLD);
    const db = openDatabase(dbPath);
    try {
      db.prepare('INSERT INTO projects (id, name, primary_path, created_at, last_accessed_at) VALUES (?, ?, ?, 1, 1)').run(NEW, 'stale', '/p/stale');
    } finally {
      db.close();
    }
    const preflight = await dbRenameStep(registryRewrite(ctx())).preflight(ctx());
    expect(preflight.refusal).toContain(`projects.id already has rows for "${NEW}"`);
  });
});
