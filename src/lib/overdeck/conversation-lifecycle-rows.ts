/**
 * Lean conversation rows for the lifecycle passes (PAN-5804).
 *
 * The boot repair and the agent pass read thousands of rows per tick, so this
 * door selects only the columns those passes decide on. Unlike
 * `rowToLegacyConversation`, it reads no session index per row. The batched end
 * writes every row in one transaction, and each UPDATE re-checks the row, so a
 * row another writer ended, archived or released after it was listed is left
 * alone.
 */
import { getOverdeckDatabase } from './infra.js';

export interface ConversationLifecycleRow {
  readonly name: string;
  /** `tmux_session`, or `conv-<name>` when the column is NULL. */
  readonly tmuxSession: string;
  readonly status: 'active' | 'ended';
  readonly createdAtMs: number;
  readonly endedAtMs: number | null;
  readonly lastAttachedAtMs: number | null;
  readonly forkStatus: string | null;
  /** PAN-8169: set while the conversation waits for its first start; no pass ends such a row. */
  readonly awaitingStart: string | null;
  readonly clearedToConvId: string | null;
  /** The name starts with `agent-`, `planning-` or `specialist-`. */
  readonly isAgentRow: boolean;
}

interface LifecycleRowRecord {
  name: string;
  tmux_session: string;
  status: string;
  created_at: number | null;
  ended_at: number | null;
  last_attached_at: number | null;
  fork_status: string | null;
  awaiting_start: string | null;
  cleared_to_conv_id: string | null;
  is_agent_row: number;
}

const AGENT_ROW_SQL = `(name LIKE 'agent-%' OR name LIKE 'planning-%' OR name LIKE 'specialist-%')`;

/** Unarchived, non-vault rows not released to another machine. `scope: 'agent'` keeps agent rows only; `status` filters when given. */
export function listConversationLifecycleRows(filter: { scope: 'all' | 'agent'; status?: 'active' }): ConversationLifecycleRow[] {
  const where = [
    'archived_at IS NULL',
    'released_to IS NULL',
    `origin <> 'vault'`,
  ];
  if (filter.scope === 'agent') where.push(AGENT_ROW_SQL);
  if (filter.status) where.push(`status = 'active'`);
  const rows = getOverdeckDatabase()
    .prepare(`
      SELECT name,
        COALESCE(tmux_session, 'conv-' || name) AS tmux_session,
        status, created_at, ended_at, last_attached_at, fork_status, awaiting_start, cleared_to_conv_id,
        ${AGENT_ROW_SQL} AS is_agent_row
      FROM conversations
      WHERE ${where.join(' AND ')}
    `)
    .all<LifecycleRowRecord>();
  return rows.map((row) => ({
    name: row.name,
    tmuxSession: row.tmux_session,
    status: row.status === 'active' ? 'active' : 'ended',
    createdAtMs: Number(row.created_at ?? 0),
    endedAtMs: row.ended_at == null ? null : Number(row.ended_at),
    lastAttachedAtMs: row.last_attached_at == null ? null : Number(row.last_attached_at),
    forkStatus: row.fork_status ?? null,
    awaitingStart: row.awaiting_start ?? null,
    clearedToConvId: row.cleared_to_conv_id ?? null,
    isAgentRow: Number(row.is_agent_row) === 1,
  }));
}

/** Ends each row at its `endedAtMs` in one transaction, leaving rows another writer ended, archived or released, and rows that wait to start (PAN-8169). Returns rows changed. */
export function markConversationRowsEnded(entries: readonly { name: string; endedAtMs: number }[]): number {
  if (entries.length === 0) return 0;
  const db = getOverdeckDatabase();
  const statement = db.prepare(`
    UPDATE conversations SET status = 'ended', ended_at = ?
    WHERE name = ? AND status = 'active' AND archived_at IS NULL AND released_to IS NULL AND origin <> 'vault'
      AND awaiting_start IS NULL
  `);
  return db.transaction(() => entries.reduce(
    (changed, entry) => changed + Number(statement.run(entry.endedAtMs, entry.name).changes),
    0,
  ))();
}
