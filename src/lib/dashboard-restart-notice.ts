/**
 * PAN-8411: before a planned restart, ask the running dashboard to tell its open pages. Without the notice a page
 * sees only a lost connection and says it cannot reach the server.
 *
 * Only the stop door calls this (`platform-lifecycle.ts`). It never throws: an older server (404), a refused
 * connection and the time limit all mean "go on with the restart".
 */
import { getInternalTokenRetryingMissing, INTERNAL_TOKEN_HEADER } from './internal-token.js';

const RESTART_NOTICE_TIMEOUT_MS = 1_000;

export async function announceDashboardRestart(apiPort: number): Promise<void> {
  // An AbortController, not AbortSignal.timeout: fake timers cannot drive the latter.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESTART_NOTICE_TIMEOUT_MS);
  try {
    const token = getInternalTokenRetryingMissing();
    await fetch(`http://127.0.0.1:${apiPort}/api/system/restart-notice`, {
      method: 'POST',
      headers: token ? { [INTERNAL_TOKEN_HEADER]: token } : {},
      signal: controller.signal,
    });
  } catch {
    // The restart goes on without the notice.
  } finally {
    clearTimeout(timer);
  }
}
