import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getConversationLedgerCosts,
  getConversationLedgerCostsFullScan,
} from '../../../src/lib/overdeck/conversation-ledger-costs.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';

// A module-wide mock: infra.ts then also skips the install, which is the state under test.
vi.mock('../../../src/lib/overdeck/cost-session-rollup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/cost-session-rollup.js')>()),
  ensureCostSessionRollup: vi.fn(() => false),
}));

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6436-ledger-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

describe('getConversationLedgerCosts rollup fallback (PAN-6436)', () => {
  it('falls back to the full scan with one warning when the rollup cannot be installed', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = getOverdeckDatabase();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'cost_session_rollup'").get()).toBeUndefined();
    db.prepare("INSERT INTO conversations (id, name, cwd, created_at) VALUES ('c1', 'c1', '/tmp', 0)").run();
    db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES ('c1', 'claude-code', 'loc-1', 0)").run();
    db.prepare(`INSERT INTO cost_events (ts, session_id, input, output, cache_read, cache_write, cost)
      VALUES (1, 'loc-1', 10, 20, 0, 0, 0.5)`).run();

    const first = getConversationLedgerCosts();
    expect(first).toEqual(getConversationLedgerCostsFullScan());
    expect([...first.values()]).toEqual([{ cost: 0.5, tokens: 30 }]);
    getConversationLedgerCosts();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]![0])).toContain('[cost-session-rollup]');
  });
});
