import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getEventsFilePath } from '../../../../lib/costs/events.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { sourceWorkerBootstrap } from '../../../../lib/module-worker.js';
import { __testInternals, runDashboardDbJob, type DashboardDbOperation } from '../dashboard-db-task.js';
import { usageLedgerKeptFile } from '../usage-ledger.js';

describe('dashboard DB worker entry', () => {
  const { workerScriptUrl } = __testInternals;

  it('resolves the built worker from the dist root for any dashboard chunk', () => {
    expect(workerScriptUrl('file:///opt/overdeck/dist/dashboard/server.js').href)
      .toBe('file:///opt/overdeck/dist/dashboard/dashboard-db-worker.js');
    expect(workerScriptUrl('file:///opt/overdeck/dist/dashboard/specialists-DFhmTtop.js').href)
      .toBe('file:///opt/overdeck/dist/dashboard/dashboard-db-worker.js');
  });

  // tsx's CommonJS entry registers a loader path that does not exist on a Node without `registerHooks` support in tsx.
  it('loads tsx by its ES module entry in a source worker', () => {
    expect(sourceWorkerBootstrap(new URL('file:///opt/overdeck/worker.ts'))).toContain('/dist/esm/api/index.mjs"');
  });

  it('keeps source-mode and unbundled JavaScript resolution', () => {
    expect(workerScriptUrl('file:///opt/overdeck/src/dashboard/server/services/dashboard-db-task.ts').href)
      .toBe('file:///opt/overdeck/src/dashboard/server/services/dashboard-db-worker.ts');
    expect(workerScriptUrl('file:///opt/overdeck/src/dashboard/server/services/dashboard-db-task.js').href)
      .toBe('file:///opt/overdeck/src/dashboard/server/services/dashboard-db-worker.js');
  });
});

// PAN-3930: polling snapshots always go to the real worker (never the Vitest
// inline path). From source the worker is a `.ts` file whose imports use `.js`
// specifiers; spawned as a raw Node worker it died with ERR_MODULE_NOT_FOUND on
// its first relative import. OVERDECK_HOME is a per-fork temp dir (tests/setup).
describe('dashboard DB worker under a source run', () => {
  afterEach(async () => {
    __testInternals.forceWorkerPath(false);
    await __testInternals.terminateWorkers();
  });

  it('serves a polling snapshot from the real worker thread', async () => {
    const result = await runDashboardDbJob<Array<[string, unknown]>>('getAgentCostStats', {
      agentIds: ['agent-a'],
      nowMs: Date.now(),
    });
    expect(Array.isArray(result)).toBe(true);
  }, 30_000);

  // PAN-7176: the next ones go through the worker's own switch, not the Vitest inline path.
  it('reads the cost archive in the real worker and leaves the rows in the kept file', async () => {
    const file = getEventsFilePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), type: 'cost', issueId: 'PAN-1', cost: 0.5 })}\n`);
    rmSync(usageLedgerKeptFile(), { force: true });
    __testInternals.forceWorkerPath(true);
    try {
      await runDashboardDbJob('rebuildUsageLedger');
      const kept = JSON.parse(readFileSync(usageLedgerKeptFile(), 'utf8')) as { offset: number; rows: Array<[string, { issueId: string; cost: number }]> };
      expect(kept.offset).toBe(statSync(file).size);
      expect(kept.rows.map(([, row]) => [row.issueId, row.cost])).toEqual([['PAN-1', 0.5]]);
    } finally {
      rmSync(usageLedgerKeptFile(), { force: true });
      rmSync(file, { force: true });
    }
  }, 30_000);

  it('fills the day rollup in the real worker and reads the cost from it (PAN-7371)', async () => {
    __testInternals.forceWorkerPath(true);
    await expect(runDashboardDbJob('ensureCostIssueDayRollup')).resolves.toBe(true);
    await expect(runDashboardDbJob('listDeliveryCostRows', { prefixes: ['PAN'], startMs: 0, endMs: Date.now() })).resolves.toEqual([]);
  }, 30_000);

  // The correction writes to both cost stores from the worker, not through progress batches.
  it('corrects past Claude cost in the real worker (PAN-7459)', async () => {
    const realHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), 'pan-7459-worker-'));
    process.env.HOME = home;
    const session = '22222222-2222-4222-8222-222222222222';
    const path = join(home, '.claude', 'projects', '-proj', `${session}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(import.meta.dirname, '../../../../lib/costs/__tests__/fixtures/claude/advisor-session.jsonl'), path);
    utimesSync(path, 1, 1);
    const db = getOverdeckDatabase();
    try {
      db.prepare("INSERT INTO cost_events (ts, session_id, session_type, request_id) VALUES (1, ?, 'work', 'req-pan-7459-boot')").run(session);
      __testInternals.forceWorkerPath(true);
      await expect(runDashboardDbJob('costReconcileSweep', { source: 'claude-correction', maxMs: 30_000 }))
        .resolves.toMatchObject({ filesRead: 1, remaining: 0, missingRequests: 7, advisorCalls: 1, errors: [] });
      await expect(runDashboardDbJob('costReconcileSweep', { source: 'claude-makeup', maxMs: 30_000 })).resolves.toMatchObject({ done: true, sessions: 0, errors: [] });
      await expect(runDashboardDbJob('costReconcileSweep', { source: 'claude-double-count', maxMs: 30_000 })).resolves.toMatchObject({ done: true, sessions: 0, errors: [] });
      expect(db.prepare('SELECT ROUND(SUM(cost), 4) AS total FROM cost_events WHERE session_id = ?').get(session)).toEqual({ total: 2.8061 });
    } finally {
      db.prepare('DELETE FROM cost_events WHERE session_id = ?').run(session);
      process.env.HOME = realHome;
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('fails a job the worker does not know instead of answering that it is done', async () => {
    __testInternals.forceWorkerPath(true);
    await expect(runDashboardDbJob('noSuchJob' as DashboardDbOperation)).rejects.toThrow('Unknown dashboard database job: noSuchJob');
  }, 30_000);
});
