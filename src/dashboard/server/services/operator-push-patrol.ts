/**
 * PAN-7128 WI-15: hosts the operator-push patrol in the dashboard process,
 * where the review starter is registered. Every `OPERATOR_PUSH_INTERVAL_MS` it
 * runs `tickOperatorPush`; the tick decides what to read and whom to start.
 * This module owns only the timer and the process-wide skips (the shape of
 * `blocker-wake-patrol.ts`): `OVERDECK_DISABLE_OPERATOR_PUSH=1`, a peer
 * dashboard, a frozen Deacon, and an overlapping tick.
 */
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import {
  OPERATOR_PUSH_INTERVAL_MS,
  tickOperatorPush,
  type OperatorPushTickDeps,
} from '../../../lib/cloister/operator-push-tick.js';
import { isDeaconGloballyPaused } from '../../../lib/overdeck/control-settings.js';

export interface OperatorPushPatrolDeps extends OperatorPushTickDeps {
  /** The tick to run; a test seam. */
  tick?: (deps: OperatorPushTickDeps) => Promise<string[]>;
  /** True while the Deacon is frozen; a test seam. */
  isFrozen?: () => boolean;
  /** True in a peer dashboard; a test seam. */
  isPeer?: () => boolean;
}

let timer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;

function runTick(deps: OperatorPushPatrolDeps): void {
  const log = deps.log ?? console.log;
  if (activeTick) {
    log('[operator-push] previous tick still running, skipping tick');
    return;
  }
  if ((deps.isFrozen ?? isDeaconGloballyPaused)()) return;

  activeTick = (deps.tick ?? tickOperatorPush)(deps).then((actions) => {
    for (const action of actions) log(`[operator-push] ${action}`);
  }).catch((error) => {
    console.warn('[operator-push] tick failed:', error);
  }).finally(() => {
    activeTick = null;
  });
}

export function startOperatorPushPatrol(deps: OperatorPushPatrolDeps = {}): boolean {
  if (process.env.OVERDECK_DISABLE_OPERATOR_PUSH === '1') return false;
  // A peer dashboard shares the primary's workspaces; only the primary reads remotes and starts reviews.
  if ((deps.isPeer ?? isPeerDashboardProcess)()) return false;
  if (timer) return false;

  timer = setInterval(() => runTick(deps), OPERATOR_PUSH_INTERVAL_MS);
  timer.unref?.();
  return true;
}

export function stopOperatorPushPatrol(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
