import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getEventsFilePath } from '../../../../lib/costs/events.js';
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

  it('fails a job the worker does not know instead of answering that it is done', async () => {
    __testInternals.forceWorkerPath(true);
    await expect(runDashboardDbJob('noSuchJob' as DashboardDbOperation)).rejects.toThrow('Unknown dashboard database job: noSuchJob');
  }, 30_000);
});
