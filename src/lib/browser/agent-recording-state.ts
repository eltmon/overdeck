/**
 * The running recording of each tab (PAN-6043 PRD D-14). A leaf module (Playwright types only):
 * `agent-recording.ts` starts and stops recordings, and `agent-sessions.ts` `pointerFor` draws the
 * agent pointer into them, without an import cycle between the two.
 */
import type { CDPSession, Page } from 'playwright-core';

export interface RunningRecording {
  /** The agent that started it, or `operator`. */
  readonly owner: string;
  /** The helper page that runs the encoder. */
  readonly encoder: Page;
  /** The recording's own CDP session on the tab's page. */
  readonly session: CDPSession;
  readonly startedAt: string;
  readonly framesInFlight: Set<Promise<void>>;
}

/** Keyed by the tab object, so a crash replacement starts clean. */
export const runningRecordings = new WeakMap<object, RunningRecording>();

type CursorWindow = { __overdeckRecorder: { cursor: (x: number, y: number, click: boolean) => void } };

/** D-18: the running recording, for `browser_status`. */
export function recordingOf(tab: object): { readonly startedAt: string } | null {
  const recording = runningRecordings.get(tab);
  return recording ? { startedAt: recording.startedAt } : null;
}

/** Draws the agent cursor (and a click ring) into the tab's recording, if one runs. */
export function recordingPointer(tab: object, phase: 'move' | 'click', x: number, y: number): void {
  const recording = runningRecordings.get(tab);
  if (!recording) return;
  void recording.encoder
    .evaluate(([px, py, click]) => (globalThis as unknown as CursorWindow).__overdeckRecorder.cursor(px, py, click), [x, y, phase === 'click'] as const)
    .catch(() => undefined);
}
