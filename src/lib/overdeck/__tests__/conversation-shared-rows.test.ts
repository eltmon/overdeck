/** PAN-7189: conversation rows are read once and shared until a write. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import { LEGACY_CONVERSATION_SELECT, type LegacyConversationRow } from '../conversation-select.js';
import { CONVERSATION_ROWS_TOKEN_V1_OBJECTS, ensureConversationRowsToken } from '../conversation-shared-rows.js';
import {
  listActiveConversations,
  listConversations,
  rowToLegacyConversation,
  updateConversationCost,
} from '../conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';
import { getOverdeckDatabasePath } from '../paths.js';

let home: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7189-shared-rows-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

function insert(db: SqliteDatabase, name: string, createdAt: number, status = 'ended'): void {
  db.prepare(`INSERT INTO conversations (id, name, cwd, harness, created_at, status, started_by, total_cost, total_tokens, skill_overrides)
    VALUES (?, ?, '/tmp', 'claude-code', ?, ?, 'operator', 1.5, 100, '{"a":true}')`).run(`id-${name}`, name, createdAt, status);
}

function insertFile(db: SqliteDatabase, name: string, locator: string, createdAt: number): void {
  db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)')
    .run(`id-${name}`, 'claude-code', locator, createdAt);
}

/** Three listed rows, newest first: c, b (active), a. */
function seed(): SqliteDatabase {
  const db = getOverdeckDatabase();
  insert(db, 'a', 1_000);
  insert(db, 'b', 2_000, 'active');
  insert(db, 'c', 3_000);
  insertFile(db, 'a', 'session-a', 1_000);
  return db;
}

/** The list query as it was before the rows were shared: the oracle. */
function directRows(db: SqliteDatabase, tail = '', ...params: number[]) {
  return db.prepare(`${LEGACY_CONVERSATION_SELECT}
    WHERE c.archived_at IS NULL AND c.name NOT LIKE 'agent-%' AND c.name NOT LIKE 'planning-%'
      AND c.name NOT LIKE 'specialist-%' AND c.origin <> 'vault'
    ORDER BY c.created_at DESC ${tail}`).all<LegacyConversationRow>(...params).map(rowToLegacyConversation);
}

function countListReads(db: SqliteDatabase): () => number {
  const spy = vi.spyOn(db, 'prepare');
  return () => spy.mock.calls.filter(([sql]) => sql.includes(LEGACY_CONVERSATION_SELECT)).length;
}

const names = (): string[] => listConversations().map((row) => row.name);

function token(db: SqliteDatabase): string | undefined {
  return db.prepare('SELECT token FROM conversation_rows_token WHERE id = 1').get<{ token: string }>()?.token;
}

describe('shared conversation rows', () => {
  it('reads the table once for many callers', () => {
    const db = getOverdeckDatabase();
    db.transaction(() => {
      for (let i = 0; i < 5_500; i += 1) {
        const listed = i % 27 === 0;
        insert(db, listed ? `conv${i}` : `agent-${i}`, i, i % 54 === 0 ? 'active' : 'ended');
      }
    })();
    const expected = directRows(db);
    const reads = countListReads(db);

    for (let i = 0; i < 20; i += 1) {
      expect(listConversations()).toEqual(expected);
      expect(listActiveConversations()).toEqual(expected.filter((row) => row.status === 'active'));
    }

    expect(expected).toHaveLength(204);
    expect(reads()).toBe(1);
  });

  const writes: Array<[string, (db: SqliteDatabase) => void]> = [
    ['insert into conversations', (db) => insert(db, 'd', 4_000)],
    ['update of conversations', (db) => { db.prepare("UPDATE conversations SET title = 'new' WHERE name = 'a'").run(); }],
    ['delete from conversations', (db) => { db.prepare("DELETE FROM conversations WHERE name = 'c'").run(); }],
    ['insert into conversation_files', (db) => insertFile(db, 'a', 'session-a2', 9_000)],
    ['update of conversation_files', (db) => { db.prepare("UPDATE conversation_files SET locator = 'moved'").run(); }],
    ['delete from conversation_files', (db) => { db.prepare('DELETE FROM conversation_files').run(); }],
  ];

  it.each(writes)('drops the rows after a write: %s', (_label, write) => {
    const db = seed();
    const before = listConversations();
    write(db);
    const after = listConversations();
    expect(after).not.toEqual(before);
    expect(after).toEqual(directRows(db));
  });

  it.each(writes)('drops the rows after a write by a second connection: %s', (_label, write) => {
    const db = seed();
    const before = listConversations();
    const other = openDatabase(getOverdeckDatabasePath());
    try {
      write(other);
    } finally {
      other.close();
    }
    const after = listConversations();
    expect(after).not.toEqual(before);
    expect(after).toEqual(directRows(db));
  });

  it('keeps the rows after a write to another table', () => {
    const db = seed();
    listConversations();
    const reads = countListReads(db);
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('pan-7189', 'x')").run();
    expect(names()).toEqual(['c', 'b', 'a']);
    expect(reads()).toBe(0);
  });

  it('never serves rows of a rolled-back transaction', () => {
    const db = seed();
    expect(() => db.transaction(() => {
      insert(db, 'ghost', 9_000);
      expect(names()).toEqual(['ghost', 'c', 'b', 'a']);
      throw new Error('undo');
    })()).toThrow('undo');
    insert(db, 'd', 4_000);
    expect(names()).toEqual(['d', 'c', 'b', 'a']);
  });

  it('reads without sharing when the token table is missing', () => {
    const db = seed();
    listConversations();
    db.exec('DROP TABLE conversation_rows_token');
    for (const name of CONVERSATION_ROWS_TOKEN_V1_OBJECTS.slice(1)) db.exec(`DROP TRIGGER ${name}`);
    const reads = countListReads(db);
    expect(names()).toEqual(['c', 'b', 'a']);
    insert(db, 'd', 4_000);
    expect(names()).toEqual(['d', 'c', 'b', 'a']);
    expect(reads()).toBe(2);
  });

  it.each(CONVERSATION_ROWS_TOKEN_V1_OBJECTS.slice(1))('installs again when one trigger is missing: %s', (trigger) => {
    getOverdeckDatabase().exec(`DROP TRIGGER ${trigger}`);
    closeOverdeckDatabase();
    const present = getOverdeckDatabase().prepare("SELECT name FROM sqlite_master WHERE name LIKE 'conversation_rows_token%'")
      .all<{ name: string }>().map((row) => row.name);
    expect(present.sort()).toEqual([...CONVERSATION_ROWS_TOKEN_V1_OBJECTS].sort());
  });

  it('installs nothing when a table it watches is missing', () => {
    const db = openDatabase(join(home, 'empty.db'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      db.exec('CREATE TABLE conversations (id text)');
      expect(ensureConversationRowsToken(db)).toBe(false);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%token%'").all()).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('opening the database again keeps the token', () => {
    const first = token(seed());
    closeOverdeckDatabase();
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(token(getOverdeckDatabase())).toBe(first);
  });

  it.each([[2, 0], [2, 1], [0, 0], [-1, 1], [2, -5], [10, 2], [2, 10]])(
    'limit and offset give the same page as the query: limit %i, offset %i',
    (limit, offset) => {
      const db = seed();
      expect(listConversations({ limit, offset })).toEqual(directRows(db, 'LIMIT ? OFFSET ?', limit, offset));
    },
  );

  it('rows are frozen', () => {
    seed();
    const row = listConversations()[0] as { title: string | null; skillOverrides: Record<string, boolean> };
    expect(() => { row.title = 'changed'; }).toThrow(TypeError);
    expect(() => { row.skillOverrides.a = false; }).toThrow(TypeError);
  });

  it('the array belongs to the caller', () => {
    seed();
    listConversations().pop();
    listActiveConversations().pop();
    expect(names()).toEqual(['c', 'b', 'a']);
    expect(listActiveConversations().map((row) => row.name)).toEqual(['b']);
  });

  it('an equal cost keeps the rows', () => {
    const db = seed();
    listConversations();
    const reads = countListReads(db);
    updateConversationCost('a', 1.5, 100);
    updateConversationCost('a', 1.5);
    expect(names()).toEqual(['c', 'b', 'a']);
    expect(reads()).toBe(0);
  });

  it.each([[2.5, 100], [1.5, 200], [2.5, undefined]])('a changed cost is stored and drops the rows: %s, %s', (cost, tokens) => {
    seed();
    listConversations();
    updateConversationCost('a', cost, tokens);
    expect(listConversations().find((row) => row.name === 'a'))
      .toMatchObject({ totalCost: cost, totalTokens: tokens ?? 100 });
  });
});
