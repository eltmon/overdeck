/**
 * Periodic cost reconciliation delegates transcript walking and parsing to the
 * long DB worker lane. The main thread records returned events through the cost
 * write door and persists path/mtime/size verdicts and byte-offset cursors for
 * later sweeps.
 *
 * PAN-7459: the last step of a tick corrects past Claude cost from the
 * transcripts (`claude-cost-correction.ts`). The worker does all of it, for at
 * most 30 seconds in each tick, until no changed transcript is left.
 *
 * PAN-7830: after it, sessions without any figure from the time when the packages
 * had no recorder get their costs (`claude-cost-makeup.ts`), in the same way and
 * until it says that it is done.
 *
 * PAN-7841: the very last step takes out replies that were counted twice, where a
 * transcript proves it (`double-count-correction.ts`), also until it is done.
 */
import { formatUsd, isAgentPane, paneAgentKey } from '@overdeck/contracts';
import {
  recordCollectedCostEvents,
  recordOverdeckCostEvents,
  type PiCollectBatch,
  type PiCollectResult,
} from '../../../lib/costs/reconciler.js';
import type { CostEvent, SkipVerdictEntry } from '../../../lib/overdeck/cost.js';
import type { ClaudeCostCorrectionResult } from '../../../lib/costs/claude-cost-correction.js';
import type { ClaudeCostMakeupResult } from '../../../lib/costs/claude-cost-makeup.js';
import type { DoubleCountResult } from '../../../lib/costs/double-count-correction.js';
import { createCostWritePacer } from '../../../lib/overdeck/cost-batch.js';
import { recordFileReconcileStates } from '../../../lib/costs/skip-cache.js';
import { getBackendPanes } from './backend-inventory.js';
import { runDashboardDbJob } from './dashboard-db-task.js';

const RECONCILE_INTERVAL_MS = 5 * 60_000;
const RECONCILE_BATCH_EVENTS = 250;
const RECONCILE_BATCH_VERDICTS = 100;
/** Startup and this often: an unscoped sweep of every agent dir (PAN-6484). */
export const FULL_SWEEP_INTERVAL_MS = 60 * 60_000;
/** An agent id stays in the interval sweep scope this long after it was last seen live. */
export const RECENT_AGENT_GRACE_MS = 30 * 60_000;
const CLAUDE_CORRECTION_MAX_MS = 30_000;
const CLAUDE_MAKEUP_MAX_MS = 30_000;
const DOUBLE_COUNT_MAX_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;
let lastFullSweepAtMs: number | null = null;
/** Transcripts the last correction run left unread; above 0 the next tick goes on. */
let correctionRemaining = 0;
/** Sessions the last run left because its time was over, and whether none is left for good. */
let makeup = { remaining: 0, done: false };
let doubleCount = { remaining: 0, done: false };
const recentlyLiveAgents = new Map<string, number>();

/** Record the live agent panes and return every agent id seen live within the grace window. */
async function refreshRecentlyLiveAgents(nowMs: number): Promise<string[]> {
  const panes = await getBackendPanes().catch(() => []);
  for (const pane of panes) {
    if (pane.state !== 'exited' && isAgentPane(pane)) recentlyLiveAgents.set(paneAgentKey(pane), nowMs);
  }
  for (const [agentId, seenAtMs] of recentlyLiveAgents) {
    if (nowMs - seenAtMs > RECENT_AGENT_GRACE_MS) recentlyLiveAgents.delete(agentId);
  }
  return [...recentlyLiveAgents.keys()].sort();
}

async function correctPastClaudeCosts(): Promise<void> {
  try {
    const done = await runDashboardDbJob<ClaudeCostCorrectionResult>('costReconcileSweep', { source: 'claude-correction', maxMs: CLAUDE_CORRECTION_MAX_MS });
    correctionRemaining = done.remaining;
    if (done.filesRead === 0 && done.errors.length === 0) return;
    console.log(
      `[cost-reconciler] Claude cost correction: ${done.filesRead} transcript(s) read, ${done.remaining} left, ` +
      `${done.corrected} request(s) corrected, ${done.lateUsage} completed from a later line, ${done.advisorCalls} advisor call(s) and ${done.missingRequests} missing request(s) added, ` +
      `${formatUsd(done.addedUsd)} added, ${done.errors.length} error(s)`,
    );
    for (const err of done.errors.slice(0, 5)) console.warn(`[cost-reconciler] ${err.path}: ${err.error}`);
  } catch (err) {
    console.warn('[cost-reconciler] Claude cost correction failed:', err instanceof Error ? err.message : err);
  }
}

async function makeUpMissingClaudeCosts(): Promise<void> {
  try {
    const { done, remaining, waiting, sessions, requests, addedUsd, errors } = await runDashboardDbJob<ClaudeCostMakeupResult>(
      'costReconcileSweep', { source: 'claude-makeup', maxMs: CLAUDE_MAKEUP_MAX_MS },
    );
    makeup = { remaining, done };
    if (sessions === 0 && errors.length === 0) return;
    console.log(
      `[cost-reconciler] Claude costs added afterwards: ${sessions} session(s), ${requests} request(s), ${formatUsd(addedUsd)}, ` +
      `${remaining} left, ${waiting} still at work, ${errors.length} error(s)`,
    );
    for (const err of errors.slice(0, 5)) console.warn(`[cost-reconciler] ${err.path}: ${err.error}`);
  } catch (err) {
    console.warn('[cost-reconciler] Adding the missing Claude costs failed:', err instanceof Error ? err.message : err);
  }
}

async function takeOutDoubleCounts(): Promise<void> {
  try {
    const { done, remaining, sessions, entries, removedUsd, errors } = await runDashboardDbJob<DoubleCountResult>(
      'costReconcileSweep', { source: 'claude-double-count', maxMs: DOUBLE_COUNT_MAX_MS },
    );
    doubleCount = { remaining, done };
    if (sessions === 0 && errors.length === 0) return;
    console.log(
      `[cost-reconciler] Costs that were counted twice: ${sessions} session(s), ${entries} entries and ${formatUsd(removedUsd)} taken out, ` +
      `${remaining} left, ${errors.length} error(s)`,
    );
    for (const err of errors.slice(0, 5)) console.warn(`[cost-reconciler] ${err.path}: ${err.error}`);
  } catch (err) {
    console.warn('[cost-reconciler] Taking out costs that were counted twice failed:', err instanceof Error ? err.message : err);
  }
}

async function runCostReconcileOnce(reason: 'startup' | 'interval'): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const nowMs = Date.now();
    const recentAgentIds = await refreshRecentlyLiveAgents(nowMs);
    const fullSweep = reason === 'startup' || lastFullSweepAtMs === null || nowMs - lastFullSweepAtMs >= FULL_SWEEP_INTERVAL_MS;
    const scope = fullSweep ? {} : { agentIds: recentAgentIds };
    const runCollectors = fullSweep || recentAgentIds.length > 0;
    let sweepFailed = false;
    // One pacer per sweep: each batch is one paced write, never one commit per event (PAN-6109).
    const pacer = createCostWritePacer();
    const result = {
      eventsImported: 0,
      duplicatesSkipped: 0,
      cacheSkipped: 0,
      errors: [] as PiCollectResult['errors'],
    };
    if (runCollectors) {
      const piCollected = await runDashboardDbJob<PiCollectResult>('costReconcileSweep', {
        source: 'pi', maxEvents: RECONCILE_BATCH_EVENTS, maxVerdicts: RECONCILE_BATCH_VERDICTS, ...scope,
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
    }
    if (result.eventsImported > 0 || result.cacheSkipped > 0 || result.errors.length > 0) {
      console.log(
        `[cost-reconciler] ${reason} ${fullSweep ? 'full' : `scoped(${recentAgentIds.length})`} sweep: ${result.eventsImported} imported, ` +
        `${result.cacheSkipped} cache-skipped, ${result.duplicatesSkipped} duplicate(s), ` +
        `${result.errors.length} error(s)`,
      );
    }
    if (result.errors.length > 0) {
      for (const err of result.errors.slice(0, 5)) {
        console.warn(`[cost-reconciler] ${err.path}: ${err.error}`);
      }
    }
    // PAN-6436: off the main thread, on the 'long' DB worker lane. Runs every
    // tick regardless of runCollectors (Decision 9).
    const backfillResult = await runDashboardDbJob<{ updated: number }>('reclassifyUnknownCostEvents');
    if (backfillResult.updated > 0) {
      console.log(`[cost-reconciler] ${reason} UNKNOWN backfill: ${backfillResult.updated} updated`);
    }
    // `ohmypi` (PAN-8267): the sessions of Pi-family conversations and workers, which no hook records.
    for (const source of runCollectors ? ['codex', 'ohmypi'] as const : []) {
      try {
        type Batch = {
          events: CostEvent[];
          verdicts: SkipVerdictEntry[];
        };
        let imported = 0;
        const swept = await runDashboardDbJob<{
          stats: { scanned: number; cacheSkipped: number };
        }>('costReconcileSweep', {
          source, maxEvents: RECONCILE_BATCH_EVENTS, maxVerdicts: RECONCILE_BATCH_VERDICTS, ...scope,
        }, async (progress) => {
          const batch = progress as Batch;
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
          `[cost-reconciler] ${reason} ${fullSweep ? 'full' : `scoped(${recentAgentIds.length})`} ${source} sweep: ` +
          `${swept.stats.scanned} scanned, ${swept.stats.cacheSkipped} cache-skipped, ${imported} imported`,
        );
      } catch (err) {
        sweepFailed = true;
        console.warn(`[cost-reconciler] ${source} sweep failed:`, err instanceof Error ? err.message : err);
      }
    }
    if (fullSweep && !sweepFailed) lastFullSweepAtMs = nowMs;
    if (fullSweep || correctionRemaining > 0) await correctPastClaudeCosts();
    if (!makeup.done && (fullSweep || makeup.remaining > 0)) await makeUpMissingClaudeCosts();
    if (!doubleCount.done && (fullSweep || doubleCount.remaining > 0)) await takeOutDoubleCounts();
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
  lastFullSweepAtMs = null;
  correctionRemaining = 0;
  makeup = { remaining: 0, done: false };
  doubleCount = { remaining: 0, done: false };
  recentlyLiveAgents.clear();
}
