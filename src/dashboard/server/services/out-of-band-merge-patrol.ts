/**
 * PAN-5967: hosts the out-of-band merge sweep in the dashboard process, where
 * `postMergeLifecycle` and its single-flight guards live. Every
 * `OUT_OF_BAND_MERGE_INTERVAL_MS` it runs `tickOutOfBandMerges`; the tick
 * decides which issues merged. This module owns only the timer and the
 * process-wide skips: a peer dashboard, a frozen Deacon, and an overlapping
 * tick.
 */
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import {
  OUT_OF_BAND_MERGE_INTERVAL_MS,
  tickOutOfBandMerges,
  type OutOfBandMergeDeps,
} from '../../../lib/cloister/out-of-band-merge-sweep.js';
import { isDeaconGloballyPaused } from '../../../lib/overdeck/control-settings.js';

export interface OutOfBandMergePatrolDeps extends OutOfBandMergeDeps {
  /** The tick to run; a test seam. */
  tick?: (deps: OutOfBandMergeDeps) => Promise<string[]>;
  /** True while the Deacon is frozen; a test seam. */
  isFrozen?: () => boolean;
}

let timer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;

function runTick(deps: OutOfBandMergePatrolDeps): void {
  const log = deps.log ?? console.log;
  if (activeTick) {
    log('[out-of-band-merge] previous tick still running, skipping tick');
    return;
  }
  if ((deps.isFrozen ?? isDeaconGloballyPaused)()) return;

  activeTick = (deps.tick ?? tickOutOfBandMerges)(deps).then((actions) => {
    for (const action of actions) log(`[out-of-band-merge] ${action}`);
  }).catch((error) => {
    console.warn('[out-of-band-merge] tick failed:', error);
  }).finally(() => {
    activeTick = null;
  });
}

export function startOutOfBandMergePatrol(deps: OutOfBandMergePatrolDeps = {}): boolean {
  // A peer dashboard shares the primary's database and agents; only the
  // primary runs post-merge lifecycles.
  if (isPeerDashboardProcess()) return false;
  if (timer) return false;

  timer = setInterval(() => runTick(deps), OUT_OF_BAND_MERGE_INTERVAL_MS);
  timer.unref?.();
  return true;
}

export function stopOutOfBandMergePatrol(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
