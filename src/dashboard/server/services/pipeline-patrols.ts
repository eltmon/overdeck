/**
 * Starts and stops the dashboard's journal-driven pipeline patrols, and logs
 * each one's start or skip. Split out of `main.ts`, which sits at the file-size
 * ceiling (PAN-7128).
 *
 * - Blocker wake (PAN-4451): wakes a work agent whose declared blockers
 *   (`pan task block --on`) all merged.
 * - Operator push (PAN-7128): notices the operator's push or pull request for a
 *   `push_policy: operator` issue and starts review.
 */
import { startBlockerWakePatrol, stopBlockerWakePatrol } from './blocker-wake-patrol.js';
import { startOperatorPushPatrol, stopOperatorPushPatrol } from './operator-push-patrol.js';

const PATROLS = [
  { name: 'Blocker-wake', start: startBlockerWakePatrol, disableEnv: 'OVERDECK_DISABLE_BLOCKER_WAKE' },
  { name: 'Operator-push', start: startOperatorPushPatrol, disableEnv: null },
] as const;

export function startPipelinePatrols(isPeerDashboard: boolean): void {
  for (const patrol of PATROLS) {
    if (patrol.start()) console.log(`[overdeck] ${patrol.name} patrol started`);
    else if (isPeerDashboard) console.log(`[overdeck] ${patrol.name} patrol SKIPPED — peer dashboard spawns nothing`);
    else console.log(`[overdeck] ${patrol.name} patrol SKIPPED${patrol.disableEnv ? ` (${patrol.disableEnv}=1)` : ''}`);
  }
}

export function stopPipelinePatrols(): void {
  stopBlockerWakePatrol();
  stopOperatorPushPatrol();
}
