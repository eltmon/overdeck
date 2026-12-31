/**
 * PAN-4544 NFR-1: a poll of GET /api/costs/stream blocks the event loop for less
 * than 50 ms, however large the cost history is. 800,000 rows are 400 MB of
 * events.jsonl at the measured 499 bytes a line.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';

import { getCostsStreamHandler } from '../../../dashboard/server/routes/costs.js';
import { CostResolverLive } from '../cost.js';
import { closeOverdeckDatabase, getOverdeckDatabase, makeDbLive } from '../infra.js';

const ROWS = 800_000;

describe('GET /api/costs/stream event-loop delay', () => {
  const originalOverdeckHome = process.env.OVERDECK_HOME;
  let tempHome: string;
  let dbPath: string;

  beforeAll(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'pan-4544-stream-delay-'));
    process.env.OVERDECK_HOME = tempHome;
    dbPath = join(tempHome, 'overdeck.db');
    const db = getOverdeckDatabase(dbPath);
    // One row a second, ending now; `id` order is time order, as for live ingest.
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS})
       INSERT INTO cost_events (ts, issue_id, agent_id, session_type, provider, model, input, output, cache_read, cache_write, cost, request_id)
       SELECT ? - (${ROWS} - i) * 1000, 'PAN-' || (i % 500), 'agent-' || (i % 50), 'implementation', 'anthropic', 'claude-test',
              100, 50, 20, 10, 0.01, 'req-' || i
       FROM n`,
    ).run(Date.now());
    closeOverdeckDatabase();
  }, 600_000);

  afterAll(() => {
    closeOverdeckDatabase();
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('stays below 50 ms for one poll without since and 20 with it', async () => {
    // One layer for all calls, so the measurement holds no database opening.
    const runtime = ManagedRuntime.make(CostResolverLive.pipe(Layer.provide(makeDbLive(dbPath))));
    try {
      // Builds the layer before the monitor starts.
      await runtime.runPromise(Effect.void);
      const since = new Date(Date.now() - 500 * 1000).toISOString();
      const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

      const delay = monitorEventLoopDelay({ resolution: 5 });
      delay.enable();
      await pause();
      await runtime.runPromise(getCostsStreamHandler(null, '500'));
      for (let poll = 0; poll < 20; poll++) {
        await pause();
        await runtime.runPromise(getCostsStreamHandler(since, '500'));
      }
      await pause();
      delay.disable();

      const maxMs = delay.max / 1e6;
      console.log(`cost stream event-loop delay over ${ROWS} rows: max ${maxMs.toFixed(1)} ms`);
      expect(maxMs).toBeLessThan(50);
    } finally {
      await runtime.dispose();
    }
  }, 120_000);
});
