/**
 * Sync primitives for overdeck cost_events — used by the hot path
 * appendCostEventSync() in lib/costs/events.ts, which must stay sync
 * (the caller is a fire-and-forget best-effort write after JSONL append).
 *
 * The Effect-based CostWriter.record() path goes through CostArchiveLive;
 * this sync path mirrors only the cache-table insert into overdeck.db.
 */
import { EFFORT_LEVELS, isEffortLevel, type EffortLevel } from '@overdeck/contracts';
import type { CostEvent } from '../costs/events.js';
import { getOverdeckDatabase } from './infra.js';
import type { SqliteDatabase } from '../database/driver.js';
import { ensureCostIssueRollup } from './cost-issue-rollup.js';
import { deriveTieredAgentCostRole } from '../agents/tier-metrics.js';
export { getAgentCostStats, type AgentCostStats } from './cost-agent-stats.js';
/**
 * Query total memory-extraction cost in USD for an issue within a time window.
 * Mirrors the queryMemoryExtractionCostUsd function from cost-events-db.
 * startTs/endTs are ISO timestamp strings; overdeck stores ts as epoch milliseconds.
 */
export function queryMemoryExtractionCostUsd(opts: {
  issueId: string;
  startTs: string;
  endTs?: string;
}): number {
  const db = getOverdeckDatabase();
  const startMillis = new Date(opts.startTs).getTime();
  const conditions = [
    'UPPER(issue_id) = UPPER(?)',
    "source_file = 'memory-extraction'",
    'ts >= ?',
  ];
  const params: (string | number)[] = [opts.issueId, startMillis];
  if (opts.endTs) {
    conditions.push('ts <= ?');
    params.push(new Date(opts.endTs).getTime());
  }
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost), 0) AS total FROM cost_events WHERE ${conditions.join(' AND ')}`,
    )
    .get(...params) as { total: number } | undefined;
  return row?.total ?? 0;
}

/**
 * Best-effort sync insert of a cost event into overdeck.db.
 * Returns true on success, false if row was a duplicate (request_id conflict).
 * Throws on unexpected errors — caller wraps in try/catch.
 * `db` defaults to the shared door; the cost hook passes an insert-only
 * connection from openOverdeckDatabaseForInsert in insert-only-db.ts (PAN-5879).
 */
export function insertCostEvent(event: CostEvent, db: SqliteDatabase = getOverdeckDatabase()): boolean {
  const row: Record<string, string | number | null> = {
    ts: new Date(event.ts).getTime(),
    issue_id: event.issueId ?? null,
    agent_id: event.agentId ?? null,
    session_id: event.sessionId ?? null,
    session_type: event.sessionType ?? null,
    provider: event.provider ?? null,
    model: event.model ?? null,
    input: event.input,
    output: event.output,
    cache_read: event.cacheRead,
    cache_write: event.cacheWrite,
    cost: event.cost,
    request_id: event.requestId ?? null,
    source_file: event.source ?? null,
    effort: event.effort ?? null,
    account_key: event.accountKey ?? null,
  };
  const insert = (values: Record<string, string | number | null>): boolean => {
    const columns = Object.keys(values);
    return db
      .prepare(`INSERT OR IGNORE INTO cost_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...Object.values(values)).changes > 0;
  };
  try {
    return insert({ ...row, cache_write_1h: event.cacheWrite1h ?? null, context_tokens: event.contextTokens ?? null });
  } catch (error) {
    // PAN-7459: the hook never changes the schema, so after an update it can run
    // before the dashboard has added these two columns.
    if (!(error instanceof Error) || !error.message.includes('has no column named')) throw error;
    return insert(row);
  }
}

// ── Records-layer helpers ─────────────────────────────────────────────────────

function getCostSinceSync(startTs: Date): number {
  const db = getOverdeckDatabase();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost), 0) AS total_cost FROM cost_events
       WHERE ts >= ?`,
    )
    .get(startTs.getTime()) as { total_cost: number } | undefined;
  return row?.total_cost ?? 0;
}

export function getTodayCost(now = new Date()): number {
  const utcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return getCostSinceSync(utcMidnight);
}

export interface TodayCostSummary {
  dailyTotal: number;
  topAgents: Array<{ agentId: string; cost: number }>;
  topIssues: Array<{ issueId: string; cost: number }>;
}

// The unary `+` keeps SQLite off the agent and issue indexes (PAN-7176). The
// database has no planner statistics, so SQLite preferred an index that matches
// the GROUP BY and read all of cost_events; the date index reads today's rows only.
export const TODAY_TOP_AGENTS_SQL = `SELECT agent_id AS id, SUM(cost) AS cost FROM cost_events
       WHERE ts >= ? AND +agent_id IS NOT NULL AND agent_id != ''
       GROUP BY +agent_id
       ORDER BY cost DESC, id
       LIMIT ?`;
export const TODAY_TOP_ISSUES_SQL = `SELECT UPPER(issue_id) AS id, SUM(cost) AS cost FROM cost_events
       WHERE ts >= ? AND issue_id IS NOT NULL AND issue_id != ''
       GROUP BY +UPPER(issue_id)
       ORDER BY cost DESC, id
       LIMIT ?`;

/**
 * Today's (UTC) spend with the top agents and issues by cost, read from
 * cost_events. Backs the Metrics page (`/api/metrics/costs`,
 * `/api/metrics/summary`); replaces the never-written cost-data.json (PAN-4052).
 */
export function getTodayCostSummary(now = new Date(), limit = 10): TodayCostSummary {
  const sinceMillis = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const db = getOverdeckDatabase();
  const topAgents = db
    .prepare(TODAY_TOP_AGENTS_SQL)
    .all(sinceMillis, limit) as Array<{ id: string; cost: number }>;
  const topIssues = db
    .prepare(TODAY_TOP_ISSUES_SQL)
    .all(sinceMillis, limit) as Array<{ id: string; cost: number }>;
  return {
    dailyTotal: getCostSinceSync(new Date(sinceMillis)),
    topAgents: topAgents.map((r) => ({ agentId: r.id, cost: r.cost ?? 0 })),
    topIssues: topIssues.map((r) => ({ issueId: r.id, cost: r.cost ?? 0 })),
  };
}

/**
 * Returns the total cost in USD for an issue (for records.ts projectUsage).
 * Returns null if no cost events exist.
 */
export function getCostForIssue(issueId: string): { totalCost: number } | null {
  const db = getOverdeckDatabase();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost), 0) AS total_cost FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)`,
    )
    .get(issueId) as { total_cost: number } | undefined;
  if (!row || row.total_cost === 0) return null;
  return { totalCost: row.total_cost };
}

// ── IssueAggregate helpers (for routes/costs.ts and cli/commands/cost.ts) ─────

export interface ModelBreakdown {
  cost: number;
  calls: number;
  tokens: number;
}

export interface StageBreakdown {
  cost: number;
  calls: number;
  tokens: number;
}

export interface IssueAggregate {
  issueId: string;
  totalCost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  lastUpdated: string;
  budgetWarning: boolean;
  models: Record<string, ModelBreakdown>;
  providers: Record<string, number>;
  stages: Record<string, StageBreakdown>;
  budget?: number;
  /** Cache-write tokens without a recorded duration, counted at the lower 5-minute price (PAN-7459). One-issue reads only. */
  unknownCacheWrite?: number;
}

function getModelBreakdownForIssueSync(issueId: string): Record<string, ModelBreakdown> {
  const db = getOverdeckDatabase();
  const rows = db
    .prepare(
      `SELECT model,
              SUM(cost) AS cost,
              COUNT(*)  AS calls,
              SUM(input + output + cache_read + cache_write) AS tokens
       FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)
       GROUP BY model`,
    )
    .all(issueId) as Array<{ model: string; cost: number; calls: number; tokens: number }>;
  const result: Record<string, ModelBreakdown> = {};
  for (const r of rows) {
    result[r.model ?? 'unknown'] = { cost: r.cost ?? 0, calls: r.calls ?? 0, tokens: r.tokens ?? 0 };
  }
  return result;
}

function getStageBreakdownForIssueSync(issueId: string): Record<string, StageBreakdown> {
  const db = getOverdeckDatabase();
  const rows = db
    .prepare(
      `SELECT session_type AS stage,
              SUM(cost) AS cost,
              COUNT(*)  AS calls,
              SUM(input + output + cache_read + cache_write) AS tokens
       FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)
       GROUP BY session_type`,
    )
    .all(issueId) as Array<{ stage: string; cost: number; calls: number; tokens: number }>;
  const result: Record<string, StageBreakdown> = {};
  for (const r of rows) {
    result[r.stage ?? 'unknown'] = { cost: r.cost ?? 0, calls: r.calls ?? 0, tokens: r.tokens ?? 0 };
  }
  return result;
}

function getProviderBreakdownForIssueSync(issueId: string): Record<string, number> {
  const db = getOverdeckDatabase();
  const rows = db
    .prepare(
      `SELECT COALESCE(provider, 'unknown') AS provider,
              SUM(cost) AS cost
       FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)
       GROUP BY COALESCE(provider, 'unknown')`,
    )
    .all(issueId) as Array<{ provider: string; cost: number }>;
  const result: Record<string, number> = {};
  for (const r of rows) {
    result[r.provider] = r.cost ?? 0;
  }
  return result;
}

type IssueTotalsRow = {
  issue_id: string;
  total_cost: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  last_updated: number;
};
type IssueModelRow = { issue_id: string; model: string | null; cost: number; calls: number; tokens: number };
type IssueStageRow = { issue_id: string; stage: string | null; cost: number; calls: number; tokens: number };
type IssueProviderRow = { issue_id: string; provider: string; cost: number };

/**
 * PAN-4724: the per-issue aggregate read from the trigger-maintained
 * `cost_issue_rollup` (~3k grain rows) instead of every `cost_events` row.
 * Same columns and shapes as the full-scan queries in getCostsByIssueFullScan.
 */
export const COST_ISSUE_ROLLUP_READ_SQL = {
  totals: `SELECT issue_key AS issue_id, SUM(cost) AS total_cost, SUM(input) AS input_tokens,
                  SUM(output) AS output_tokens, SUM(cache_read) AS cache_read_tokens,
                  SUM(cache_write) AS cache_write_tokens, MAX(last_ts) AS last_updated
           FROM cost_issue_rollup GROUP BY issue_key ORDER BY total_cost DESC`,
  models: `SELECT issue_key AS issue_id, model, SUM(cost) AS cost, SUM(calls) AS calls, SUM(tokens) AS tokens
           FROM cost_issue_rollup GROUP BY issue_key, model`,
  stages: `SELECT issue_key AS issue_id, session_type AS stage, SUM(cost) AS cost, SUM(calls) AS calls, SUM(tokens) AS tokens
           FROM cost_issue_rollup GROUP BY issue_key, session_type`,
  providers: `SELECT issue_key AS issue_id, COALESCE(provider, 'unknown') AS provider, SUM(cost) AS cost
              FROM cost_issue_rollup GROUP BY issue_key, COALESCE(provider, 'unknown')`,
} as const;

let rollupFallbackWarned = false;

function warnRollupFallbackOnce(): void {
  if (rollupFallbackWarned) return;
  rollupFallbackWarned = true;
  console.warn('[cost-issue-rollup] rollup unavailable; using full-scan aggregate');
}

/**
 * Get aggregated costs by issue. Mirrors getCostsByIssueFromDb from cost-events-db.
 * overdeck stores ts as epoch milliseconds — MAX(ts) is converted to ISO string for lastUpdated.
 * Reads the cost_issue_rollup; falls back to the full scan when it cannot be installed.
 */
export function getCostsByIssue(): Record<string, IssueAggregate> {
  const db = getOverdeckDatabase();
  if (!ensureCostIssueRollup(db)) {
    warnRollupFallbackOnce();
    return getCostsByIssueFullScan();
  }
  return shapeIssueAggregates(
    db.prepare(COST_ISSUE_ROLLUP_READ_SQL.totals).all() as IssueTotalsRow[],
    db.prepare(COST_ISSUE_ROLLUP_READ_SQL.models).all() as IssueModelRow[],
    db.prepare(COST_ISSUE_ROLLUP_READ_SQL.stages).all() as IssueStageRow[],
    db.prepare(COST_ISSUE_ROLLUP_READ_SQL.providers).all() as IssueProviderRow[],
  );
}

/**
 * Reference full-table aggregate (pre-PAN-4724). Used as the fallback when the
 * rollup is not installed and as the equivalence oracle in tests. Do not call it
 * on a polling path.
 */
export function getCostsByIssueFullScan(): Record<string, IssueAggregate> {
  const db = getOverdeckDatabase();
  const rows = db
    .prepare(
      `SELECT UPPER(issue_id) AS issue_id,
              SUM(cost)        AS total_cost,
              SUM(input)       AS input_tokens,
              SUM(output)      AS output_tokens,
              SUM(cache_read)  AS cache_read_tokens,
              SUM(cache_write) AS cache_write_tokens,
              MAX(ts)          AS last_updated
       FROM cost_events
       GROUP BY UPPER(issue_id)
       ORDER BY total_cost DESC`,
    )
    .all() as IssueTotalsRow[];

  // PAN-472: fetch per-model, per-stage, and per-provider breakdowns for ALL issues
  // in grouped queries instead of full-table scans per issue. The old N+1 shape
  // ran 1 + 2x308 sync queries (~3.7s of event-loop blocking) per call — and the
  // Command Deck polls this every 15s.
  const modelRows = db
    .prepare(
      `SELECT UPPER(issue_id) AS issue_id,
              model,
              SUM(cost) AS cost,
              COUNT(*)  AS calls,
              SUM(input + output + cache_read + cache_write) AS tokens
       FROM cost_events
       GROUP BY UPPER(issue_id), model`,
    )
    .all() as IssueModelRow[];
  const stageRows = db
    .prepare(
      `SELECT UPPER(issue_id) AS issue_id,
              session_type AS stage,
              SUM(cost) AS cost,
              COUNT(*)  AS calls,
              SUM(input + output + cache_read + cache_write) AS tokens
       FROM cost_events
       GROUP BY UPPER(issue_id), session_type`,
    )
    .all() as IssueStageRow[];
  const providerRows = db
    .prepare(
      `SELECT UPPER(issue_id) AS issue_id,
              COALESCE(provider, 'unknown') AS provider,
              SUM(cost) AS cost
       FROM cost_events
       GROUP BY UPPER(issue_id), COALESCE(provider, 'unknown')`,
    )
    .all() as IssueProviderRow[];

  return shapeIssueAggregates(rows, modelRows, stageRows, providerRows);
}

function shapeIssueAggregates(
  rows: IssueTotalsRow[],
  modelRows: IssueModelRow[],
  stageRows: IssueStageRow[],
  providerRows: IssueProviderRow[],
): Record<string, IssueAggregate> {
  const modelsByIssue: Record<string, Record<string, ModelBreakdown>> = {};
  for (const r of modelRows) {
    (modelsByIssue[r.issue_id] ??= {})[r.model ?? 'unknown'] = {
      cost: r.cost ?? 0,
      calls: r.calls ?? 0,
      tokens: r.tokens ?? 0,
    };
  }
  const stagesByIssue: Record<string, Record<string, StageBreakdown>> = {};
  for (const r of stageRows) {
    (stagesByIssue[r.issue_id] ??= {})[r.stage ?? 'unknown'] = {
      cost: r.cost ?? 0,
      calls: r.calls ?? 0,
      tokens: r.tokens ?? 0,
    };
  }
  const providersByIssue: Record<string, Record<string, number>> = {};
  for (const r of providerRows) {
    (providersByIssue[r.issue_id] ??= {})[r.provider] = r.cost ?? 0;
  }

  const result: Record<string, IssueAggregate> = {};
  for (const row of rows) {
    result[row.issue_id] = {
      issueId: row.issue_id,
      totalCost: row.total_cost ?? 0,
      inputTokens: row.input_tokens ?? 0,
      outputTokens: row.output_tokens ?? 0,
      cacheReadTokens: row.cache_read_tokens ?? 0,
      cacheWriteTokens: row.cache_write_tokens ?? 0,
      lastUpdated: row.last_updated != null ? new Date(row.last_updated).toISOString() : new Date().toISOString(),
      budgetWarning: false,
      models: modelsByIssue[row.issue_id] ?? {},
      providers: providersByIssue[row.issue_id] ?? {},
      stages: stagesByIssue[row.issue_id] ?? {},
    };
  }
  return result;
}

/**
 * PAN-7176: `getCostForIssueAggregate(issueId)?.totalCost ?? null` in one small read of the
 * rollup, for callers that need no breakdown. Null when the issue has no cost events.
 */
export function getIssueTotalCost(issueId: string): number | null {
  const db = getOverdeckDatabase();
  if (!ensureCostIssueRollup(db)) return getCostForIssueAggregate(issueId)?.totalCost ?? null;
  const row = db
    .prepare('SELECT SUM(cost) AS total, COUNT(*) AS grains FROM cost_issue_rollup WHERE issue_key = UPPER(?)')
    .get(issueId) as { total: number | null; grains: number };
  return row.grains === 0 ? null : row.total ?? 0;
}

export interface IssueSessionCost {
  sessionId: string;
  agentId: string | null;
  cost: number;
  tokenCount: number;
}

/**
 * PAN-7320: one row per (session, agent) of an issue, highest cost first. Rows
 * without a session (background calls) and memory-extraction rows, whose
 * agent_id is the session's own id, are not sessions.
 */
export function getIssueSessionCosts(issueId: string): IssueSessionCost[] {
  return getOverdeckDatabase()
    .prepare(
      `SELECT session_id AS sessionId,
              agent_id   AS agentId,
              COALESCE(SUM(cost), 0) AS cost,
              COALESCE(SUM(input + output + cache_read + cache_write), 0) AS tokenCount
       FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)
         AND session_id IS NOT NULL AND agent_id IS NOT session_id
       GROUP BY session_id, agent_id
       ORDER BY cost DESC`,
    )
    .all(issueId) as IssueSessionCost[];
}

/**
 * Get aggregated costs for a single issue. Mirrors getCostForIssueFromDb.
 */
export function getCostForIssueAggregate(issueId: string): IssueAggregate | null {
  const db = getOverdeckDatabase();
  const row = db
    .prepare(
      `SELECT UPPER(issue_id) AS issue_id,
              SUM(cost)        AS total_cost,
              SUM(input)       AS input_tokens,
              SUM(output)      AS output_tokens,
              SUM(cache_read)  AS cache_read_tokens,
              SUM(cache_write) AS cache_write_tokens,
              MAX(ts)          AS last_updated,
              -- The usage ledger's rule (unknownCacheWrite in usage-ledger.ts).
              SUM(CASE WHEN cache_write_1h IS NULL AND provider = 'anthropic' AND cost > 0
                        AND COALESCE(source_file, '') NOT LIKE 'background:%'
                       THEN cache_write ELSE 0 END) AS unknown_cache_write
       FROM cost_events
       WHERE UPPER(issue_id) = UPPER(?)
       GROUP BY UPPER(issue_id)`,
    )
    .get(issueId) as {
    issue_id: string;
    total_cost: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    last_updated: number;
    unknown_cache_write: number | null;
  } | undefined;

  if (!row) return null;

  return {
    issueId: row.issue_id,
    totalCost: row.total_cost ?? 0,
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    cacheReadTokens: row.cache_read_tokens ?? 0,
    cacheWriteTokens: row.cache_write_tokens ?? 0,
    lastUpdated: row.last_updated != null ? new Date(row.last_updated).toISOString() : new Date().toISOString(),
    budgetWarning: false,
    models: getModelBreakdownForIssueSync(row.issue_id),
    providers: getProviderBreakdownForIssueSync(row.issue_id),
    stages: getStageBreakdownForIssueSync(row.issue_id),
    unknownCacheWrite: row.unknown_cache_write ?? 0,
  };
}

export interface DailyTrend {
  date: string;
  totalCost: number;
  eventCount: number;
  totalTokens: number;
}

/**
 * Get daily cost totals for trend charts.
 */
export function getDailyTrendsSync(opts: { days?: number; issueId?: string } = {}): DailyTrend[] {
  const db = getOverdeckDatabase();
  const days = opts.days ?? 30;
  const sinceMillis = Date.now() - days * 86_400_000;
  const conditions = ['ts >= ?'];
  const params: (string | number)[] = [sinceMillis];
  if (opts.issueId) {
    conditions.push('UPPER(issue_id) = UPPER(?)');
    params.push(opts.issueId);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const rows = db
    .prepare(
      `SELECT DATE(datetime(ts / 1000, 'unixepoch')) AS date,
              SUM(cost)  AS total_cost,
              COUNT(*)   AS event_count,
              SUM(input + output + cache_read + cache_write) AS total_tokens
       FROM cost_events
       ${where}
       GROUP BY DATE(datetime(ts / 1000, 'unixepoch'))
       ORDER BY date ASC`,
    )
    .all(...params) as Array<{ date: string; total_cost: number; event_count: number; total_tokens: number }>;
  return rows.map((r) => ({
    date: r.date,
    totalCost: r.total_cost ?? 0,
    eventCount: r.event_count ?? 0,
    totalTokens: r.total_tokens ?? 0,
  }));
}

/**
 * Get today's (last 24 hours) cost for a specific agent.
 * Used for per-agent cost limit checks to match the cap's daily window.
 */
export function getAgentDailyCost(agentId: string): number {
  const db = getOverdeckDatabase();
  const sinceMillis = Date.now() - 24 * 60 * 60 * 1000; // Last 24 hours
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost), 0) AS total_cost FROM cost_events
       WHERE agent_id = ? AND ts >= ?`,
    )
    .get(agentId, sinceMillis) as { total_cost: number } | undefined;
  return row?.total_cost ?? 0;
}

export interface EffortRollup {
  effort: EffortLevel | 'unrecorded';
  totalCost: number;
  calls: number;
  totalTokens: number;
}

/** Cost grouped by the effort each row ran at (PAN-4259); NULL rows bucket as `unrecorded`. */
export function getEffortRollup(issueId?: string): EffortRollup[] {
  const db = getOverdeckDatabase();
  const where = issueId ? 'WHERE UPPER(issue_id) = UPPER(?)' : '';
  const params = issueId ? [issueId] : [];
  const rows = db
    .prepare(
      `SELECT effort,
              SUM(cost) AS total_cost,
              COUNT(*)  AS calls,
              SUM(input + output + cache_read + cache_write) AS total_tokens
       FROM cost_events
       ${where}
       GROUP BY effort`,
    )
    .all(...params) as Array<{ effort: string | null; total_cost: number; calls: number; total_tokens: number }>;
  const rank = (e: EffortRollup['effort']) => (e === 'unrecorded' ? EFFORT_LEVELS.length : EFFORT_LEVELS.indexOf(e));
  const byEffort = new Map<EffortRollup['effort'], EffortRollup>();
  for (const r of rows) {
    const effort = isEffortLevel(r.effort) ? r.effort : 'unrecorded';
    const prev = byEffort.get(effort);
    byEffort.set(effort, {
      effort,
      totalCost: (prev?.totalCost ?? 0) + (r.total_cost ?? 0),
      calls: (prev?.calls ?? 0) + (r.calls ?? 0),
      totalTokens: (prev?.totalTokens ?? 0) + (r.total_tokens ?? 0),
    });
  }
  return [...byEffort.values()].sort((a, b) => rank(a.effort) - rank(b.effort));
}

/** `+source_file` keeps the ts-range plan: without it SQLite walks cost_source_file_idx for the GROUP BY (PAN-6201). */
export const BACKGROUND_COST_BY_SOURCE_SQL = `SELECT source_file AS source, COALESCE(SUM(cost), 0) AS cost
       FROM cost_events
       WHERE ts >= ?
         AND (source_file LIKE 'background:%' OR source_file = 'memory-extraction')
       GROUP BY +source_file`;

/**
 * Get background cost by source_file for last N hours.
 * Mirrors getBackgroundCostBySource from cost-events-db.
 * overdeck stores ts as epoch milliseconds.
 */
export function getBackgroundCostBySource(hours = 24): Record<string, number> {
  const db = getOverdeckDatabase();
  const sinceMillis = Date.now() - hours * 3_600_000;
  const rows = db
    .prepare(BACKGROUND_COST_BY_SOURCE_SQL)
    .all(sinceMillis) as Array<{ source: string | null; cost: number }>;
  const out: Record<string, number> = {};
  for (const row of rows) {
    if (row.source) out[row.source] = row.cost ?? 0;
  }
  return out;
}

/**
 * Get per-agent cost rollup. Mirrors getAgentRollup from cost-events-db.
 * Optional issueId narrows to events for that issue.
 * overdeck stores ts as epoch milliseconds — converted to ISO for firstEvent/lastEvent.
 */
export interface AgentRollup {
  agentId: string;
  role: string;
  totalCost: number;
  calls: number;
  totalTokens: number;
  firstEvent: string;
  lastEvent: string;
}

export function getAgentRollup(issueId?: string): AgentRollup[] {
  const db = getOverdeckDatabase();
  const where = issueId ? 'WHERE UPPER(issue_id) = UPPER(?)' : '';
  const params = issueId ? [issueId] : [];
  const rows = db
    .prepare(
      `SELECT agent_id,
              SUM(cost)                                    AS total_cost,
              COUNT(*)                                     AS calls,
              SUM(input + output + cache_read + cache_write) AS total_tokens,
              MIN(ts)                                      AS first_event,
              MAX(ts)                                      AS last_event
       FROM cost_events
       ${where}
       GROUP BY agent_id
       ORDER BY total_cost DESC`,
    )
    .all(...params) as Array<{
    agent_id: string | null;
    total_cost: number;
    calls: number;
    total_tokens: number;
    first_event: number | null;
    last_event: number | null;
  }>;
  return rows
    .filter((r) => r.agent_id != null)
    .map((r) => ({
      agentId: r.agent_id as string,
      role: deriveTieredAgentCostRole(r.agent_id as string, issueId),
      totalCost: r.total_cost ?? 0,
      calls: r.calls ?? 0,
      totalTokens: r.total_tokens ?? 0,
      firstEvent: r.first_event != null ? new Date(r.first_event).toISOString() : new Date().toISOString(),
      lastEvent: r.last_event != null ? new Date(r.last_event).toISOString() : new Date().toISOString(),
    }));
}

/**
 * getCavemanExperimentData equivalent.
 * The overdeck cost_events table has no caveman_variant column — this column
 * was dropped as zero-read bloat in the overdeck schema (overdeck-schema.ts).
 * Returns empty array since there is nothing to query.
 */
export interface CavemanExperimentRow {
  variant: string;
  eventCount: number;
  avgOutputTokens: number;
  totalOutputTokens: number;
  avgInputTokens: number;
  avgCost: number;
  totalCost: number;
}

export function getCavemanExperimentData(): CavemanExperimentRow[] {
  return [];
}
