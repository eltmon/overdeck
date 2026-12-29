/**
 * Claude context per role over five weeks (PAN-7459), for Work → Analytics:
 * the median size of a session's first request, and the average context of
 * every request. Both come from `cost_events.context_tokens`, which only
 * requests of main Claude transcripts have, so subagents and advisor calls
 * change no role's numbers. Runs in the database worker.
 */
import { CALLS_SQL } from '../costs/correction-ids.js';
import { getOverdeckDatabase } from './infra.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const ROLE_CONTEXT_WEEKS = 5;

export interface RoleContextWeek {
  /** Start of the 7 days, epoch ms. */
  start: number;
  /** Sessions that began in this week: the ones `medianFirst` is the median of. */
  sessions: number;
  /** Requests with a recorded context: the ones `averageContext` is the average of. */
  requests: number;
  medianFirst: number | null;
  averageContext: number | null;
}

export interface RoleContextAnswer {
  generatedAt: string;
  /** Most requests first. `weeks` is oldest first and ends now. */
  roles: Array<{ role: string; weeks: RoleContextWeek[] }>;
  advisor: Array<{ start: number; calls: number; tokens: number; cost: number }>;
}

const ROLE = `CASE session_type
    WHEN 'planning' THEN 'plan'
    WHEN 'implementation' THEN CASE WHEN agent_id GLOB 'conv-*' THEN 'conversation' ELSE 'other' END
    ELSE COALESCE(session_type, 'other') END`;
// node:sqlite binds a number as a float; without the cast the division below would not be whole.
const SINCE_START = '(ts - CAST(:start AS INTEGER))';
const WEEK = `MIN(${ROLE_CONTEXT_WEEKS - 1}, ${SINCE_START} / ${WEEK_MS})`;

// The unary `+` keeps SQLite on cost_ts_idx: it has no planner statistics, and an
// index that matches a GROUP BY column would make it read the whole table.
export const ROLE_CONTEXT_SQL = `SELECT ${ROLE} AS role, ${WEEK} AS week,
    COUNT(context_tokens) AS requests, AVG(context_tokens) AS averageContext, ${CALLS_SQL} AS calls,
    SUM(COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)) AS tokens,
    SUM(COALESCE(cost, 0)) AS cost
  FROM cost_events
  WHERE ts >= :start AND ts <= :now AND COALESCE(session_type, '') NOT IN ('background', 'memory-extraction')
    AND (context_tokens IS NOT NULL OR session_type = 'advisor')
  GROUP BY 1, 2`;

// The first request of each session: SQLite takes the other columns from the row
// with the MIN. One hook run can store several requests in the same millisecond,
// so the id decides between those; both parts fit in 63 bits for five weeks.
//
// A session with an earlier row is left out, because its first request is not
// known: it began before the window, or before Overdeck stored the context. An
// earlier row with a cache duration but no context is a subagent's, whose time is
// the transcript's while the main request gets the time the hook ran.
export const ROLE_FIRST_REQUEST_SQL = `WITH first AS (
    SELECT session_id, ts, context_tokens, ${ROLE} AS role, ${WEEK} AS week, MIN(${SINCE_START} * 2147483648 + id)
    FROM cost_events
    WHERE ts >= :start AND ts <= :now AND context_tokens IS NOT NULL AND session_id IS NOT NULL
      AND COALESCE(session_type, '') NOT IN ('advisor', 'background', 'memory-extraction')
    GROUP BY +session_id)
  SELECT role, week, context_tokens AS context FROM first
  WHERE NOT EXISTS (
    SELECT 1 FROM cost_events AS earlier
    WHERE earlier.session_id = first.session_id AND earlier.ts < first.ts
      AND (earlier.context_tokens IS NOT NULL OR earlier.cache_write_1h IS NULL))`;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function readRoleContext(nowMs: number): RoleContextAnswer {
  const db = getOverdeckDatabase();
  const range = { start: nowMs - ROLE_CONTEXT_WEEKS * WEEK_MS, now: nowMs };
  const starts = Array.from({ length: ROLE_CONTEXT_WEEKS }, (_, week) => range.start + week * WEEK_MS);
  const totals = db.prepare(ROLE_CONTEXT_SQL).all(range) as Array<{
    role: string; week: number; requests: number; averageContext: number | null; calls: number; tokens: number; cost: number;
  }>;
  const firsts = db.prepare(ROLE_FIRST_REQUEST_SQL).all(range) as Array<{ role: string; week: number; context: number }>;

  const byRole = new Map<string, RoleContextWeek[]>();
  const advisor = starts.map((start) => ({ start, calls: 0, tokens: 0, cost: 0 }));
  for (const row of totals) {
    if (row.role === 'advisor') {
      Object.assign(advisor[row.week]!, { calls: row.calls, tokens: row.tokens, cost: row.cost });
      continue;
    }
    let weeks = byRole.get(row.role);
    if (!weeks) {
      weeks = starts.map((start) => ({ start, sessions: 0, requests: 0, medianFirst: null, averageContext: null }));
      byRole.set(row.role, weeks);
    }
    Object.assign(weeks[row.week]!, { requests: row.requests, averageContext: row.averageContext });
  }
  for (const [role, weeks] of byRole) {
    weeks.forEach((entry, week) => {
      const contexts = firsts.filter((first) => first.role === role && first.week === week).map((first) => first.context);
      entry.sessions = contexts.length;
      entry.medianFirst = median(contexts);
    });
  }
  const requestsOf = (weeks: RoleContextWeek[]) => weeks.reduce((sum, week) => sum + week.requests, 0);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    roles: [...byRole]
      .map(([role, weeks]) => ({ role, weeks }))
      .sort((a, b) => requestsOf(b.weeks) - requestsOf(a.weeks) || a.role.localeCompare(b.role)),
    advisor,
  };
}
