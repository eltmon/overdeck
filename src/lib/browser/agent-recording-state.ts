/**
 * The running recording of each tab (PAN-6043 PRD D-14), for `browser_status` and the agent
 * pointer. A thin leaf over the shared recording core (PAN-6052 `captures/tab-recording.ts`): one
 * recording per tab across people and agents, so `browser_status` reports either kind.
 */
import { recordAgentPointer, recordingOf as coreRecordingOf } from './captures/tab-recording.js';

/** D-18: the running recording, for `browser_status`. */
export function recordingOf(tab: object): { readonly startedAt: string } | null {
  const recording = coreRecordingOf(tab);
  return recording ? { startedAt: recording.startedAt } : null;
}

/** Draws the agent cursor (and a click ring) into the tab's recording, if one runs. */
export function recordingPointer(tab: object, phase: 'move' | 'click', x: number, y: number): void {
  recordAgentPointer(tab, phase, x, y);
}
