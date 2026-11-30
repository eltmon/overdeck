/**
 * PAN-5701: a per-device cap on TURN relay credential mints, kept in the account's Directory
 * SQLite so a reconnect or a Durable Object eviction does not reset it. Each mint is a fresh
 * one-hour Cloudflare TURN credential; a machine or phone needs about one per relay peer
 * connection, so the cap leaves room for several peers and their retries. Only successful mints
 * count.
 */
export const TURN_MINTS_PER_WINDOW = 30;
export const TURN_MINT_WINDOW_MS = 10 * 60 * 1000;

/** True when `deviceId` may mint another credential now. Prunes rows older than the window. */
export function turnMintAllowed(sql: SqlStorage, deviceId: string, now: number): boolean {
  sql.exec('DELETE FROM turn_mints WHERE at <= ?', now - TURN_MINT_WINDOW_MS);
  const rows = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM turn_mints WHERE device_id = ?', deviceId).toArray();
  return (rows[0]?.n ?? 0) < TURN_MINTS_PER_WINDOW;
}

/** Records one successful mint for `deviceId`. */
export function recordTurnMint(sql: SqlStorage, deviceId: string, now: number): void {
  sql.exec('INSERT INTO turn_mints (device_id, at) VALUES (?, ?)', deviceId, now);
}
