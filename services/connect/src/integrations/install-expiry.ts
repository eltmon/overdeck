/**
 * The rows of an IntegrationInstall object that end at a fixed time (PAN-7696): the ids of handled events and of bound
 * Slack threads. Web APIs only. It goes by table name, not by provider, because an alarm does not say which host its
 * object belongs to. It imports no other file of `integrations/`, because install-base.ts imports it.
 */
import { INTEGRATION_HOLD_MS } from '../../../../packages/contracts/src/connect.ts';

/** D-18: a bound thread is forgotten this long after its last forwarded message. */
export const SLACK_THREAD_TTL_MS = 30 * 86_400_000;

const LIMITS = [['seen_deliveries', INTEGRATION_HOLD_MS], ['slack_threads', SLACK_THREAD_TTL_MS]] as const;

/** Deletes the rows past their limit and sets the alarm to the next one. Everything happens before the first await. */
export async function expireRows(ctx: DurableObjectState, now: number): Promise<void> {
  const sql = ctx.storage.sql;
  const next: number[] = [];
  for (const [table, limit] of LIMITS) {
    if (sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length === 0) continue;
    sql.exec(`DELETE FROM ${table} WHERE at <= ?`, now - limit);
    const oldest = sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM ${table}`).toArray()[0]?.at ?? null;
    if (oldest !== null) next.push(oldest + limit);
  }
  if (next.length > 0) await ctx.storage.setAlarm(Math.min(...next));
}
