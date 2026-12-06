import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;
let previousOverdeckHome: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'pan-overdeck-cost-background-source-'));
  previousOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = tempDir;
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (previousOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = previousOverdeckHome;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('getBackgroundCostBySource query plan and behavior (PAN-6201)', () => {
  it('opens inside the fixture OVERDECK_HOME, never the default ~/.overdeck', async () => {
    const { getOverdeckDatabasePath } = await import('../paths.js');
    expect(getOverdeckDatabasePath()).toBe(join(tempDir, 'overdeck.db'));
  });

  it('plans with cost_ts_idx and never scans cost_source_file_idx for the GROUP BY', async () => {
    const { getOverdeckDatabase } = await import('../infra.js');
    const { BACKGROUND_COST_BY_SOURCE_SQL } = await import('../cost-sync.js');
    const db = getOverdeckDatabase();

    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${BACKGROUND_COST_BY_SOURCE_SQL}`)
      .all<{ detail: string }>(Date.now() - 24 * 3_600_000);

    expect(plan.some((row) => row.detail.includes('cost_ts_idx'))).toBe(true);
    expect(plan.some((row) => row.detail.includes('SCAN cost_events USING INDEX cost_source_file_idx'))).toBe(false);
  });

  it('sums cost per background source within the window', async () => {
    const { getOverdeckDatabase } = await import('../infra.js');
    const { getBackgroundCostBySource } = await import('../cost-sync.js');
    const db = getOverdeckDatabase();
    const now = Date.now();

    db.prepare('INSERT INTO cost_events (ts, source_file, cost) VALUES (?, ?, ?)').run(now, 'background:a', 1);
    db.prepare('INSERT INTO cost_events (ts, source_file, cost) VALUES (?, ?, ?)').run(now, 'background:a', 2);
    db.prepare('INSERT INTO cost_events (ts, source_file, cost) VALUES (?, ?, ?)').run(now, 'background:b', 4);

    expect(getBackgroundCostBySource(24)).toEqual({ 'background:a': 3, 'background:b': 4 });
  });
});
