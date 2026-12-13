/**
 * Periodic cost reconciliation delegates transcript walking and parsing to the
 * long DB worker lane. The main thread records returned events through the cost
 * write door and persists path/mtime/size verdicts and byte-offset cursors for
 * later sweeps.
 */
import {
  recordCollectedCostEvents,
  recordOverdeckCostEvents,
  type PiCollectBatch,
  type PiCollectResult,
} from '../../../lib/costs/reconciler.js';
import type { CostEvent, SkipVerdictEntry } from '../../../lib/overdeck/cost.js';
import { createCostWritePacer } from '../../../lib/overdeck/cost-batch.js';
import { recordFileReconcileStates } from '../../../lib/costs/skip-cache.js';
import { runDashboardDbJob } from './dashboard-db-task.js';

const RECONCILE_INTERVAL_MS = 5 * 60_000;
const RECONCILE_BATCH_EVENTS = 250;
const RECONCILE_BATCH_VERDICTS = 100;

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;

async function runCostReconcileOnce(reason: 'startup' | 'interval'): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    // One pacer per sweep: each batch is one paced write, never one commit per event (PAN-6109).
    const pacer = createCostWritePacer();
    const result = {
      eventsImported: 0,
      duplicatesSkipped: 0,
      cacheSkipped: 0,
      errors: [] as PiCollectResult['errors'],
    };
    const piCollected = await runDashboardDbJob<PiCollectResult>('costReconcileSweep', {
      source: 'pi', maxEvents: RECONCILE_BATCH_EVENTS, maxVerdicts: RECONCILE_BATCH_VERDICTS,
    }, async (progress) => {
      const batch = progress as PiCollectBatch;
      if (batch.events.length > 0) {
        const recorded = await recordCollectedCostEvents(batch.events, { pacer });
        result.eventsImported += recorded.inserted;
        result.duplicatesSkipped += recorded.duplicates;
      }
      recordFileReconcileStates(batch.verdicts);
    });
    result.cacheSkipped += piCollected.stats.cacheSkipped;
    result.errors.push(...piCollected.errors);
    if (result.eventsImported > 0 || result.cacheSkipped > 0 || result.errors.length > 0) {
      console.log(
        `[cost-reconciler] ${reason} sweep: ${result.eventsImported} imported, ` +
        `${result.cacheSkipped} cache-skipped, ${result.duplicatesSkipped} duplicate(s), ` +
        `${result.errors.length} error(s)`,
      );
    }
    if (result.errors.length > 0) {
      for (const err of result.errors.slice(0, 5)) {
        console.warn(`[cost-reconciler] ${err.path}: ${err.error}`);
      }
    }
    // PAN-6436: off the main thread, on the 'long' DB worker lane.
    const backfillResult = await runDashboardDbJob<{ updated: number }>('reclassifyUnknownCostEvents');
    if (backfillResult.updated > 0) {
      console.log(`[cost-reconciler] ${reason} UNKNOWN backfill: ${backfillResult.updated} updated`);
    }
    try {
      type CodexBatch = {
        events: CostEvent[];
        verdicts: SkipVerdictEntry[];
      };
      let imported = 0;
      const codexResult = await runDashboardDbJob<{
        stats: { scanned: number; cacheSkipped: number };
      }>('costReconcileSweep', {
        source: 'codex', maxEvents: RECONCILE_BATCH_EVENTS, maxVerdicts: RECONCILE_BATCH_VERDICTS,
      }, async (progress) => {
        const batch = progress as CodexBatch;
        if (batch.events.length > 0) {
          const recorded = await recordOverdeckCostEvents(
            batch.events.map((event) => ({ ...event, ts: new Date(event.ts) })),
            { pacer },
          );
          imported += recorded.inserted;
        }
        recordFileReconcileStates(batch.verdicts);
      });
      console.log(
        `[cost-reconciler] ${reason} codex sweep: ${codexResult.stats.scanned} scanned, ` +
        `${codexResult.stats.cacheSkipped} cache-skipped, ${imported} imported`,
      );
    } catch (err) {
      console.warn('[cost-reconciler] codex sweep failed:', err instanceof Error ? err.message : err);
    }
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function startCostReconcileService(): void {
  if (timer) return;
  timer = setInterval(() => {
    void runCostReconcileOnce('interval').catch((err) => {
      console.warn('[cost-reconciler] interval sweep failed:', err instanceof Error ? err.message : err);
    });
  }, RECONCILE_INTERVAL_MS);
  timer.unref?.();
  void runCostReconcileOnce('startup').catch((err) => {
    console.warn('[cost-reconciler] startup sweep failed:', err instanceof Error ? err.message : err);
  });
}

export function stopCostReconcileService(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
