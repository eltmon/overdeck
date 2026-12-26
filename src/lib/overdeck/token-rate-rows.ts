/**
 * The two ledger reads behind the top bar's token rate (PAN-7208).
 *
 * `cost_events` holds millions of rows and other processes write almost all of
 * them, so the dashboard reads the last hour once through the `ts` index
 * (`seed`) and from then on only the rows with a higher id (`tail`). Neither
 * reads the whole table. Runs in the database worker, never on the main thread.
 */
import { getOverdeckDatabase } from './infra.js';

/** One `cost_events` row as the top bar's token rate reads it (PAN-7208). */
export interface TokenRateRow {
  id: number;
  /** Epoch ms. */
  ts: number;
  /** The session id: a conversation's tmux session, or an agent's id. */
  agentId: string | null;
  sessionType: string | null;
  provider: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export type TokenRateRead = { kind: 'seed'; sinceMs: number } | { kind: 'tail'; afterId: number };

export interface TokenRateReadResult {
  rows: TokenRateRow[];
  /** The id the next tail starts after. */
  lastId: number;
  /** The tail cannot continue from `afterId`: the caller must seed again. */
  reseed: boolean;
}

/** A tail this long is a cost backfill, not a minute of work. */
export const TOKEN_RATE_TAIL_LIMIT = 5_000;

const COLUMNS = `id, ts, agent_id AS agentId, session_type AS sessionType, provider,
  COALESCE(input, 0) AS input, COALESCE(output, 0) AS output,
  COALESCE(cache_read, 0) AS cacheRead, COALESCE(cache_write, 0) AS cacheWrite, COALESCE(cost, 0) AS cost`;

// The unary `+` keeps SQLite on cost_ts_idx: without planner statistics it could
// choose the primary key and read every row (see TODAY_TOP_AGENTS_SQL, cost-sync.ts).
export const TOKEN_RATE_SEED_SQL = `SELECT ${COLUMNS} FROM cost_events WHERE ts >= ? AND +id <= ?`;
export const TOKEN_RATE_TAIL_SQL = `SELECT ${COLUMNS} FROM cost_events WHERE id > ? ORDER BY id LIMIT ${TOKEN_RATE_TAIL_LIMIT}`;

export function readTokenRateRows(read: TokenRateRead): TokenRateReadResult {
  const db = getOverdeckDatabase();
  const { id: maxId } = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM cost_events').get() as { id: number };

  if (read.kind === 'seed') {
    // Bounded by maxId, so a row written between the two reads is left for the tail.
    const rows = db.prepare(TOKEN_RATE_SEED_SQL).all(read.sinceMs, maxId) as TokenRateRow[];
    return { rows, lastId: maxId, reseed: false };
  }

  // A highest id below the last one seen means the database was replaced.
  if (maxId < read.afterId) return { rows: [], lastId: read.afterId, reseed: true };
  const rows = db.prepare(TOKEN_RATE_TAIL_SQL).all(read.afterId) as TokenRateRow[];
  if (rows.length >= TOKEN_RATE_TAIL_LIMIT) return { rows: [], lastId: read.afterId, reseed: true };
  return { rows, lastId: rows.at(-1)?.id ?? read.afterId, reseed: false };
}
