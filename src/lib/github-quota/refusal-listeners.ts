/**
 * PAN-6443: the GitHub refusal listener registry, split out of `pause-gate.ts`.
 *
 * This module has only type imports, so the CLI entry can subscribe to refusals
 * at boot without loading the contracts barrel or `effect`. `pause-gate.ts`
 * notifies it from `recordGitHubRefusal` and re-exports `onGitHubRefusal`.
 */

import type {
  GitHubQuotaBucket,
  GitHubQuotaCaller,
  GitHubQuotaPool,
  GitHubRateLimitKind,
} from '@overdeck/contracts';

export interface GitHubRefusalEvent {
  caller: GitHubQuotaCaller;
  pool: GitHubQuotaPool;
  bucket: GitHubQuotaBucket;
  kind: GitHubRateLimitKind;
  ownUsageLow: boolean;
}

export type GitHubRefusalListener = (event: GitHubRefusalEvent) => void;

const listeners = new Set<GitHubRefusalListener>();

/** Subscribe to recorded refusals. Returns the unsubscribe function. */
export function onGitHubRefusal(listener: GitHubRefusalListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Deliver one recorded refusal to every listener. A listener failure never fails the caller. */
export function notifyGitHubRefusal(event: GitHubRefusalEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A listener failure never fails the caller.
    }
  }
}
