import { assessCpuPressure } from '../../../lib/cloister/cpu-pressure.js';
import { runChunkedConversationScan } from './conversation-scan-chunks.js';

/**
 * Keeps the discovered-sessions FTS index fresh (PAN-3771 layer 2).
 * The Conversations-page search corpus previously only updated when someone
 * clicked Scan or ran `pan conv scan`, so installs that never rescanned had
 * weeks of invisible sessions. The scan is incremental: unchanged files are
 * skipped by size and mtime.
 *
 * PAN-5805: the scan runs on the dashboard db worker, like the manual scan.
 * It stats every transcript and re-parses each changed one from byte 0; on the
 * main thread that took 3-18 minutes after every start and held about a fifth
 * of the event loop, which slowed every awaited request.
 *
 * PAN-6484: the scan runs as one discoverConversationFiles job and then
 * 1,000-file scanConversations chunk jobs (runChunkedConversationScan), so
 * other long-lane jobs run between chunks instead of waiting out the whole scan.
 *
 * PAN-5974: while host CPU is saturated (the governor's hold threshold, read
 * by `assessCpuPressure`), the boot pass waits and re-checks every minute, for
 * at most 15 minutes, so it does not compete with a restarted dashboard's
 * first requests. After the cap it runs anyway.
 */

const BOOT_DELAY_MS = 45000;
const PRESSURE_RECHECK_MS = 60_000;
const PRESSURE_MAX_DEFER_MS = 15 * 60_000;
const RESCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOG_PREFIX = '[conversation-rescan]';

let bootTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let running = false;
let stopped = false;

async function runScanOnce(trigger: string): Promise<void> {
  if (running || stopped) return;
  running = true;
  try {
    const result = await runChunkedConversationScan({ mode: 'system' }, { shouldStop: () => stopped });
    const elapsedMs = Math.round(result.durationMs);
    const summary = `${result.inserted} inserted, ${result.updated} updated, ${result.skipped} skipped, ${result.errors} errors`;
    console.log(`${LOG_PREFIX} ${trigger} scan complete: ${summary} (${elapsedMs}ms)`);
  } catch (error) {
    console.warn(`${LOG_PREFIX} ${trigger} scan failed:`, error);
  } finally {
    running = false;
  }
}

function scheduleBootPass(delayMs: number, deferredMs: number): void {
  bootTimer = setTimeout(() => {
    void runBootPass(deferredMs);
  }, delayMs);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();
}

async function runBootPass(deferredMs: number): Promise<void> {
  if (stopped) return;
  if (deferredMs < PRESSURE_MAX_DEFER_MS) {
    const verdict = await assessCpuPressure().catch(() => null);
    if (stopped) return;
    if (verdict?.saturated) {
      if (deferredMs === 0) {
        console.log(
          `${LOG_PREFIX} boot scan deferred: host CPU saturated (${verdict.signal} ${verdict.reading} >= ${verdict.threshold})`,
        );
      }
      scheduleBootPass(PRESSURE_RECHECK_MS, deferredMs + PRESSURE_RECHECK_MS);
      return;
    }
  }
  bootTimer = null;
  await runScanOnce(deferredMs > 0 ? `boot (deferred ${Math.round(deferredMs / 1000)}s)` : 'boot');
}

export function startConversationRescanScheduler(): void {
  if (bootTimer !== null || intervalTimer !== null) return;
  stopped = false;
  scheduleBootPass(BOOT_DELAY_MS, 0);
  intervalTimer = setInterval(() => {
    void runScanOnce('interval');
  }, RESCAN_INTERVAL_MS);
  if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
}

export async function stopConversationRescanScheduler(): Promise<void> {
  if (bootTimer !== null) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (intervalTimer !== null) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  stopped = true;
}
