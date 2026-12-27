/**
 * Conversation rows, read once and shared until a write (PAN-7189).
 *
 * About 20 callers in the dashboard server ask for the conversation list, and
 * between two writes they all get the same rows. Six triggers on `conversations`
 * and `conversation_files` put a new token in the one-row table
 * `conversation_rows_token`, and a reader compares that token before it uses a
 * kept result. The triggers see every writer: the CLI, worker threads, raw SQL.
 *
 * The token is random, not a counter: a rolled-back transaction gives a counter's
 * number back, and the next write would reach the same number with other rows.
 *
 * Installed once, all or nothing, from `ensureRuntimeIndexesSync`, and like the
 * cost rollups left out of `0000_overdeck_init.sql` and `OVERDECK_TABLE_COUNT`.
 * Code that drops and recreates one of the two tables must call
 * `ensureConversationRowsToken` afterwards: the triggers go with the table.
 */

import type { SqliteDatabase, SqliteStatement } from '../database/driver.js';

export const CONVERSATION_ROWS_TOKEN_TABLE = 'conversation_rows_token';

const WATCHED_TABLES = ['conversations', 'conversation_files'] as const;

const NEW_TOKEN_SQL = 'lower(hex(randomblob(8)))';

const TRIGGERS = [
  { name: 'conversation_rows_token_c_ai_v1', event: 'INSERT', table: 'conversations' },
  { name: 'conversation_rows_token_c_au_v1', event: 'UPDATE', table: 'conversations' },
  { name: 'conversation_rows_token_c_ad_v1', event: 'DELETE', table: 'conversations' },
  { name: 'conversation_rows_token_f_ai_v1', event: 'INSERT', table: 'conversation_files' },
  { name: 'conversation_rows_token_f_au_v1', event: 'UPDATE', table: 'conversation_files' },
  { name: 'conversation_rows_token_f_ad_v1', event: 'DELETE', table: 'conversation_files' },
] as const;

/** Every object the v1 install creates: the table and its six triggers. */
export const CONVERSATION_ROWS_TOKEN_V1_OBJECTS: readonly string[] = [
  CONVERSATION_ROWS_TOKEN_TABLE,
  ...TRIGGERS.map((trigger) => trigger.name),
];

type InstallState = 'no-conversations' | 'installed' | 'missing';

function installState(db: SqliteDatabase): InstallState {
  const names = [...WATCHED_TABLES, ...CONVERSATION_ROWS_TOKEN_V1_OBJECTS];
  const found = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')})`)
      .all<{ name: string }>(...names)
      .map((row) => row.name),
  );
  if (!WATCHED_TABLES.every((name) => found.has(name))) return 'no-conversations';
  return CONVERSATION_ROWS_TOKEN_V1_OBJECTS.every((name) => found.has(name)) ? 'installed' : 'missing';
}

function installInTransaction(db: SqliteDatabase): void {
  for (const { name } of TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS \`${name}\``);
  db.exec(`DROP TABLE IF EXISTS \`${CONVERSATION_ROWS_TOKEN_TABLE}\``);
  db.exec(`CREATE TABLE \`${CONVERSATION_ROWS_TOKEN_TABLE}\` (\`id\` integer PRIMARY KEY NOT NULL CHECK (\`id\` = 1), \`token\` text NOT NULL)`);
  db.exec(`INSERT INTO ${CONVERSATION_ROWS_TOKEN_TABLE} (id, token) VALUES (1, ${NEW_TOKEN_SQL})`);
  for (const { name, event, table } of TRIGGERS) {
    db.exec(`CREATE TRIGGER \`${name}\` AFTER ${event} ON \`${table}\` BEGIN
  UPDATE ${CONVERSATION_ROWS_TOKEN_TABLE} SET token = ${NEW_TOKEN_SQL} WHERE id = 1;
END`);
  }
}

/**
 * Install the token table and its triggers once. Returns false when one of the two
 * tables is absent (silently) or the install failed (logged); lists then read without
 * sharing. All or nothing: a table without its triggers would keep old rows for ever.
 */
export function ensureConversationRowsToken(db: SqliteDatabase): boolean {
  const state = installState(db);
  if (state === 'no-conversations') return false;
  if (state === 'installed') return true;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have finished the install while we waited for the lock.
      if (installState(db) === 'missing') installInTransaction(db);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return true;
  } catch (error) {
    console.error(`[conversation-rows-token] install failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

interface SharedRows {
  readonly tokenStatement: SqliteStatement;
  readonly token: string;
  readonly rows: readonly object[];
}

/** One kept result per database handle, so a closed and reopened database starts empty. */
const sharedByDatabase = new WeakMap<SqliteDatabase, SharedRows>();

/** The current token, or null when it cannot be read; the caller then shares nothing. */
function readToken(db: SqliteDatabase, kept: SharedRows | undefined): Pick<SharedRows, 'tokenStatement' | 'token'> | null {
  try {
    const tokenStatement = kept?.tokenStatement
      ?? db.prepare(`SELECT token FROM ${CONVERSATION_ROWS_TOKEN_TABLE} WHERE id = 1`);
    const token = tokenStatement.get<{ token: unknown }>()?.token;
    return typeof token === 'string' && token !== '' ? { tokenStatement, token } : null;
  } catch {
    return null;
  }
}

function freezeRow(row: object): void {
  const { skillOverrides } = row as { skillOverrides?: unknown };
  if (skillOverrides && typeof skillOverrides === 'object') Object.freeze(skillOverrides);
  Object.freeze(row);
}

/**
 * The rows `read` returns, kept for this database until `conversations` or
 * `conversation_files` is written by any process. There is one kept result per
 * database, so there is one `read`: the list query in `conversations.ts`. The rows
 * and the array are frozen, because every caller sees the same ones.
 */
export function sharedConversationRows<T extends object>(db: SqliteDatabase, read: () => T[]): readonly Readonly<T>[] {
  const kept = sharedByDatabase.get(db);
  // Token before rows. The other way round, a commit between the two reads would keep
  // old rows under the new token.
  const current = readToken(db, kept);
  if (current && kept?.token === current.token) return kept.rows as readonly Readonly<T>[];
  const rows = read();
  rows.forEach(freezeRow);
  Object.freeze(rows);
  if (current) sharedByDatabase.set(db, { ...current, rows });
  else sharedByDatabase.delete(db);
  return rows;
}
