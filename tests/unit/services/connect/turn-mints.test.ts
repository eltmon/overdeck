/**
 * PAN-5701: TURN credential mints are capped per device, in the account's Directory SQLite, so a
 * reconnect or an eviction does not reset the count, and only successful mints count.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import { recordTurnMint, TURN_MINT_WINDOW_MS, TURN_MINTS_PER_WINDOW, turnMintAllowed } from '../../../../services/connect/src/turn-mints.ts';

/** Durable Object `SqlStorage.exec` over node:sqlite, as directory-glue.test.ts does. */
function sqlShim(db = new DatabaseSync(':memory:')): SqlStorage {
  return {
    exec(query: string, ...bindings: Array<string | number | null>) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
}

describe('per-device TURN mint cap (PAN-5701)', () => {
  it('allows the cap per device, refuses the next mint, and frees it once the window passes', () => {
    const sql = sqlShim();
    for (const statement of SCHEMA) sql.exec(statement);
    const t0 = 10 * TURN_MINT_WINDOW_MS;
    for (let i = 0; i < TURN_MINTS_PER_WINDOW; i++) {
      expect(turnMintAllowed(sql, 'd-1', t0 + i)).toBe(true);
      recordTurnMint(sql, 'd-1', t0 + i);
    }
    expect(turnMintAllowed(sql, 'd-1', t0 + 100)).toBe(false);
    expect(turnMintAllowed(sql, 'd-2', t0 + 100)).toBe(true);
    expect(turnMintAllowed(sql, 'd-1', t0 + TURN_MINT_WINDOW_MS + TURN_MINTS_PER_WINDOW)).toBe(true);
  });

  it('keeps the count across a new storage handle (an evicted and woken object)', () => {
    const db = new DatabaseSync(':memory:');
    const first = sqlShim(db);
    for (const statement of SCHEMA) first.exec(statement);
    for (let i = 0; i < TURN_MINTS_PER_WINDOW; i++) recordTurnMint(first, 'd-1', 1_000 + i);
    expect(turnMintAllowed(sqlShim(db), 'd-1', 2_000)).toBe(false);
  });

  it('counts only recorded (successful) mints', () => {
    const sql = sqlShim();
    for (const statement of SCHEMA) sql.exec(statement);
    for (let i = 0; i < TURN_MINTS_PER_WINDOW * 2; i++) expect(turnMintAllowed(sql, 'd-1', 5_000 + i)).toBe(true);
  });
});
