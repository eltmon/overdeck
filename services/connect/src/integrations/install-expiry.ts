/**
 * What ends at a fixed time in an IntegrationInstall object. The ids of handled events and of bound Slack threads are
 * deleted here (PAN-7696). A connection that waits for a new sign-in ends too (PAN-7697): this file says when, and sets
 * the alarm for it, and `endUnrenewed` of its host (install-base.ts) deletes it. Web APIs only. It goes by table name,
 * not by provider, because an alarm does not say which host its object belongs to. It imports no other file of
 * `integrations/`, because install-base.ts imports it.
 */
import { INTEGRATION_HOLD_MS } from '../../../../packages/contracts/src/connect.ts';

/** D-18: a bound thread is forgotten this long after its last forwarded message. */
export const SLACK_THREAD_TTL_MS = 30 * 86_400_000;

/** PAN-7697: how long a connection that needs a new sign-in is kept. */
export const RECONNECT_TTL_MS = 30 * 86_400_000;
/** How long after a deletion that failed the next try comes. */
export const RECONNECT_RETRY_MS = 3_600_000;

const LIMITS = [['seen_deliveries', INTEGRATION_HOLD_MS], ['slack_threads', SLACK_THREAD_TTL_MS]] as const;

function hasTable(ctx: DurableObjectState, table: string): boolean {
  return ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
}

/**
 * When a connection is deleted unless somebody signs in again; null while it works. It counts from `updated_at`,
 * because on a row in `reconnect` only the refusal writes that.
 */
export function deletionTime(row: { readonly status: string; readonly updated_at: number }): number | null {
  return row.status === 'active' ? null : row.updated_at + RECONNECT_TTL_MS;
}

/** The connection of this object that waits for a new sign-in. */
export function waitingInstall(ctx: DurableObjectState): { readonly provider: string; readonly deletesAt: number } | null {
  if (!hasTable(ctx, 'install')) return null;
  const row = ctx.storage.sql
    .exec<{ provider: string; status: string; updated_at: number }>('SELECT provider, status, updated_at FROM install WHERE id = 1')
    .toArray()[0];
  const deletesAt = row === undefined ? null : deletionTime(row);
  return row === undefined || deletesAt === null ? null : { provider: row.provider, deletesAt };
}

/**
 * Deletes the ids past their limit and sets the alarm to the next limit, also that of a connection that waits for a new
 * sign-in. It deletes no connection: for one past its limit the alarm is set to `overdueAt`. Everything happens before
 * the first await.
 */
export async function expireRows(ctx: DurableObjectState, now: number, overdueAt = now): Promise<void> {
  const sql = ctx.storage.sql;
  const next: number[] = [];
  for (const [table, limit] of LIMITS) {
    if (!hasTable(ctx, table)) continue;
    sql.exec(`DELETE FROM ${table} WHERE at <= ?`, now - limit);
    const oldest = sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM ${table}`).toArray()[0]?.at ?? null;
    if (oldest !== null) next.push(oldest + limit);
  }
  const waiting = waitingInstall(ctx);
  if (waiting !== null) next.push(waiting.deletesAt <= now ? overdueAt : waiting.deletesAt);
  if (next.length > 0) await ctx.storage.setAlarm(Math.min(...next));
}
