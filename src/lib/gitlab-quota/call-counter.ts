/**
 * PAN-5824: GitLab requests per minute by caller and operation, over both
 * transports (a direct request starts no process, so the spawn counter in
 * `child-spawn-counter.ts` cannot see it).
 *
 * There is no timer: the first request after a minute has passed prints the
 * minute that ended, so a process that calls nothing prints nothing.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

const WINDOW_MS = 60_000;

let windowStart = 0;
let counts = new Map<string, number>();

/** Count one request about to be sent to GitLab. */
export function countGitLabCall(caller: GitHubQuotaCaller, op: string): void {
  const now = Date.now();
  if (now - windowStart >= WINDOW_MS) {
    if (counts.size > 0) {
      const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
      const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([key, count]) => `${key}=${count}`);
      console.log(`[gitlab-calls] ${total} GitLab requests in 60s: ${parts.join(', ')}`);
    }
    counts = new Map();
    windowStart = now;
  }
  const key = `${caller} ${op}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** Test seam. */
export function _resetGitLabCallCounterForTests(): void {
  windowStart = 0;
  counts = new Map();
}
