/**
 * The dashboard stop intent (PAN-6465).
 *
 * `<OVERDECK_HOME>/dashboard-stop-intent.json` says an Overdeck stop door
 * (`pan down`, `pan shutdown`, `pan reload`, `pan restart`, the supervisor's
 * restart route) is about to SIGTERM the dashboard. `stopDashboardBody` writes
 * it before the signal; the dashboard's clean stamp reads it to tell a door's
 * SIGTERM (`operator`) from any other (`signal`, such as an OS shutdown).
 */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from './paths.js';

export const DASHBOARD_STOP_INTENT_FRESH_MS = 60_000;
const CLOCK_SKEW_MS = 1_000;

export interface DashboardStopIntent {
  version: 1;
  requestedAt: string;
  requesterPid: number;
  targetPids: number[];
}

export function dashboardStopIntentPath(): string {
  return join(getOverdeckHome(), 'dashboard-stop-intent.json');
}

/** Write the intent atomically. Never throws: a failed write must not block the stop. */
export async function writeDashboardStopIntent(targetPids: readonly number[], nowMs: number = Date.now()): Promise<void> {
  const path = dashboardStopIntentPath();
  const intent: DashboardStopIntent = {
    version: 1,
    requestedAt: new Date(nowMs).toISOString(),
    requesterPid: process.pid,
    targetPids: [...targetPids],
  };
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(intent, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
  } catch (error) {
    console.warn(`[dashboard-stop-intent] could not write ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'number');
}

/** The intent, or null when the text is not a valid version-1 intent. */
export function parseDashboardStopIntent(text: string): DashboardStopIntent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const i = parsed as Record<string, unknown>;
  if (i['version'] !== 1) return null;
  if (!isIsoTime(i['requestedAt'])) return null;
  if (typeof i['requesterPid'] !== 'number') return null;
  if (!isNumberArray(i['targetPids'])) return null;
  return {
    version: 1,
    requestedAt: i['requestedAt'],
    requesterPid: i['requesterPid'],
    targetPids: i['targetPids'],
  };
}

/** True when the intent was written for the run that started at `runStartedMs` and is fresh at `nowMs` (D-3). */
export function stopIntentCoversRun(
  intent: DashboardStopIntent | null,
  run: { startedAtMs: number; nowMs: number },
): boolean {
  if (intent === null) return false;
  const requestedMs = Date.parse(intent.requestedAt);
  return (
    requestedMs >= run.startedAtMs &&
    run.nowMs - requestedMs <= DASHBOARD_STOP_INTENT_FRESH_MS &&
    requestedMs <= run.nowMs + CLOCK_SKEW_MS
  );
}
