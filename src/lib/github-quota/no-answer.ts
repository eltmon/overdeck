/**
 * PAN-7396: "GitHub was not asked, or did not answer". Whoever catches an error
 * from a GitHub read must treat this as unknown: not as closed, merged, green
 * or empty, and not as something to cache.
 */
import { isCertificateFailure, isConnectionFailure } from '../network/failure.js';
import { NetworkPausedError, type NetworkLane } from '../network/network-call.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from './pause-gate.js';
import type { GitHubQuotaCaller } from '@overdeck/contracts';

export function isNoAnswer(error: unknown): boolean {
  // Some callers wrap what they caught, so the causes count too.
  let current = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    if (current instanceof NetworkPausedError || current instanceof GitHubQuotaPausedError || current instanceof GitHubRateLimitedError) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return isConnectionFailure(error) || isCertificateFailure(error);
}

/** Callers whose reads guard an action, or that a person started. Every other caller waits its turn. */
const FOREGROUND_CALLERS: ReadonlySet<GitHubQuotaCaller> = new Set<GitHubQuotaCaller>(['merge', 'review', 'lifecycle', 'cli', 'agent']);

/**
 * The lane of a GitHub request when no `withNetworkLane` encloses it. A write
 * is always `foreground`: it is a decision already taken, and low-data mode must not drop it.
 */
export function laneForGitHubCaller(caller: GitHubQuotaCaller, options: { write?: boolean } = {}): NetworkLane {
  if (options.write || FOREGROUND_CALLERS.has(caller)) return 'foreground';
  return caller === 'github-state' ? 'pulse' : 'background';
}
