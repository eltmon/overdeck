/**
 * PAN-5701: a per-device cap on TURN relay credential mints, kept in the account's Directory
 * SQLite so a reconnect or a Durable Object eviction does not reset it. Each mint is a fresh
 * Cloudflare TURN credential valid for TURN_TTL_SECONDS (turn.ts); a machine or phone needs about
 * one per relay peer connection, so the cap leaves room for several peers and their retries.
 *
 * A mint is reserved (checked and inserted in one synchronous step) before the Cloudflare call and
 * released if that call fails. Other messages run while the call is awaited, so checking first and
 * recording afterwards would let a burst through.
 */
export const TURN_MINTS_PER_WINDOW = 30;
export const TURN_MINT_WINDOW_MS = 10 * 60 * 1000;

/** Reserves one mint for `deviceId` at `now`, or returns false at the cap. Prunes rows older than the window. */
export function reserveTurnMint(sql: SqlStorage, deviceId: string, now: number): boolean {
  sql.exec('DELETE FROM turn_mints WHERE at <= ?', now - TURN_MINT_WINDOW_MS);
  const rows = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM turn_mints WHERE device_id = ?', deviceId).toArray();
  if ((rows[0]?.n ?? 0) >= TURN_MINTS_PER_WINDOW) return false;
  sql.exec('INSERT INTO turn_mints (device_id, at) VALUES (?, ?)', deviceId, now);
  return true;
}

/** Releases a reservation made at `at` whose mint failed, so a failure does not count. */
export function releaseTurnMint(sql: SqlStorage, deviceId: string, at: number): void {
  sql.exec(
    'DELETE FROM turn_mints WHERE rowid = (SELECT rowid FROM turn_mints WHERE device_id = ? AND at = ? LIMIT 1)',
    deviceId,
    at,
  );
}
