import { normalizeHarnessName, type RuntimeName } from '@overdeck/contracts';
import { getOverdeckDatabase } from './infra.js';
import { isConversationStartedBy, type ConversationStartedBy } from './conversation-started-by.js';

/**
 * Batched conversation lookup by Claude session id (PAN-4358 review fix).
 *
 * `getConversationByClaudeSessionId()` in conversations.ts runs one query per
 * call; resolving the palette's 300-chunk candidate pool one root at a time
 * cost 250-500ms of synchronous better-sqlite3 work on the dashboard server
 * (most roots miss — agent/specialist/unregistered sessions have no
 * conversation row — and a miss scans every conversation row). This module
 * resolves every distinct root in one query instead.
 *
 * `listConversationLocators()` and `isConversationLocatorOwned()` (PAN-5369)
 * give callers that check many transcripts per tick (the orphan scan, fork
 * adoption) an index-backed ownership check instead of one full lookup per
 * transcript.
 *
 * Each row also carries who started the conversation (`startedBy`, PAN-5849)
 * and, for an agent-started row, the title or name of the conversation that
 * started it (`startedFrom`), from one LEFT JOIN in the same query.
 */

const SQLITE_MAX_PARAMS = 500;

export interface ConversationBatchLookupRow {
  name: string;
  projectKey: string | null;
  cwd: string;
  harness: RuntimeName | null;
  model: string | null;
  title: string | null;
  archived: boolean;
  /** PAN-5849: who started the row; NULL reads as unknown. */
  startedBy: ConversationStartedBy;
  /** PAN-5849 D8: the starter's title (else name), for agent rows only. */
  startedFrom: string | null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

const ROW_COLUMNS = `c.name AS name, c.project_key AS project_key, c.cwd AS cwd, c.harness AS harness, c.model AS model,
                c.title AS title, c.archived_at AS archived_at, c.tmux_session AS tmux_session,
                c.started_by AS started_by, COALESCE(s.title, s.name) AS started_from`;
const STARTER_JOIN = 'LEFT JOIN conversations s ON s.id = COALESCE(c.started_by_conversation_id, c.parent_conversation_id, c.critic_of_conversation_id)';
/** After a clear, two rows share an agent folder: the one in use first, then the newest. */
const OWNER_FIRST = 'ORDER BY c.cleared_to_conv_id IS NOT NULL, c.created_at DESC';

interface DbLookupRow {
  name: string;
  project_key: string | null;
  cwd: string;
  harness: string | null;
  model: string | null;
  title: string | null;
  archived_at: number | null;
  tmux_session: string;
  started_by: string | null;
  started_from: string | null;
}

function toLookupRow(row: DbLookupRow): ConversationBatchLookupRow {
  const startedBy = isConversationStartedBy(row.started_by) ? row.started_by : 'unknown';
  return {
    name: row.name,
    projectKey: row.project_key,
    cwd: row.cwd,
    harness: normalizeHarnessName(row.harness),
    model: row.model,
    title: row.title,
    archived: row.archived_at != null,
    startedBy,
    startedFrom: startedBy === 'agent' ? row.started_from : null,
  };
}

/** One row per matching `locator`; a locator with no conversation row is absent from the map. */
export function resolveConversationsByClaudeSessionIds(sessionIds: string[]): Map<string, ConversationBatchLookupRow> {
  const results = new Map<string, ConversationBatchLookupRow>();
  for (const batch of chunk([...new Set(sessionIds)], SQLITE_MAX_PARAMS)) {
    const rows = getOverdeckDatabase()
      .prepare(
        `SELECT cf.locator AS locator, ${ROW_COLUMNS}
         FROM conversation_files cf
         JOIN conversations c ON c.id = cf.conversation_id
         ${STARTER_JOIN}
         WHERE cf.locator IN (${batch.map(() => '?').join(', ')})`,
      )
      .all(...batch) as Array<DbLookupRow & { locator: string }>;
    for (const row of rows) results.set(row.locator, toLookupRow(row));
  }
  return results;
}

/** The conversation of each agent folder, which has the name of its terminal session (PAN-2649). */
export function resolveConversationsByAgentFolders(folders: string[]): Map<string, ConversationBatchLookupRow> {
  const results = new Map<string, ConversationBatchLookupRow>();
  for (const batch of chunk([...new Set(folders)], SQLITE_MAX_PARAMS)) {
    const rows = getOverdeckDatabase()
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM conversations c ${STARTER_JOIN}
         WHERE c.tmux_session IN (${batch.map(() => '?').join(', ')}) ${OWNER_FIRST}`,
      )
      .all(...batch) as DbLookupRow[];
    for (const row of rows) if (!results.has(row.tmux_session)) results.set(row.tmux_session, toLookupRow(row));
  }
  return results;
}

/** Every conversation of one harness that has a terminal session (a replaced one has none), the rows in use first, then the newest. */
export function listConversationsOfHarness(harness: RuntimeName): Array<{ tmuxSession: string; row: ConversationBatchLookupRow }> {
  const rows = getOverdeckDatabase()
    .prepare(`SELECT ${ROW_COLUMNS} FROM conversations c ${STARTER_JOIN} WHERE c.harness = ? AND c.tmux_session IS NOT NULL ${OWNER_FIRST}`)
    .all(harness) as DbLookupRow[];
  return rows.map((row) => ({ tmuxSession: row.tmux_session, row: toLookupRow(row) }));
}

/** Every locator owned by a conversation, across all harnesses. */
export function listConversationLocators(): Set<string> {
  const rows = getOverdeckDatabase()
    .prepare(
      `SELECT cf.locator AS locator
       FROM conversation_files cf
       JOIN conversations c ON c.id = cf.conversation_id`,
    )
    .all() as Array<{ locator: string }>;
  return new Set(rows.map((row) => row.locator));
}

/** Whether any conversation currently owns `locator`. */
export function isConversationLocatorOwned(locator: string): boolean {
  const row = getOverdeckDatabase()
    .prepare(
      `SELECT 1
       FROM conversation_files cf
       JOIN conversations c ON c.id = cf.conversation_id
       WHERE cf.locator = ?
       LIMIT 1`,
    )
    .get(locator);
  return row !== undefined;
}
