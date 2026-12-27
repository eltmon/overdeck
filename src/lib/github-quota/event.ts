/**
 * PAN-7501: which piece of work a GitHub request belongs to.
 *
 * `withGitHubEvent('close-out', 'PAN-1', run)` opens an event, and every request that `run` sends belongs to it. The
 * outer event wins: one opened inside another is part of it. An event ends with its function. A timer that was started
 * inside keeps the context, but its requests have no event, or a poller that a close-out started would be work for ever.
 *
 * Open it around a promise, never around an Effect: the context goes through `Effect.runPromise`, but not through a
 * fiber of the HTTP server.
 *
 * Each kind has a ceiling. It only names what went above it, in the log and in `pan doctor`; nothing is refused.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { defaultNetworkLane } from '../network/network-call.js';
import { gitHubBudgetDoor } from './budget.js';
import { recordGitHubEvent } from './event-record.js';

/**
 * The most requests one event of a kind should send. `scripts/github-event-ceilings.txt` holds the same numbers, and
 * they only go down (`lint-ratchet-audit.sh`). The kinds with 40 were never measured.
 */
export const GITHUB_EVENT_CEILINGS = {
  'close-out': 7,
  'clean-up': 18,
  review: 14,
  'review-remarks': 6,
  'red-check': 17,
  'test-result': 4,
  verification: 5,
  planning: 5,
  merge: 31,
  'after-merge': 20,
  promote: 40,
  conflict: 40,
  blocker: 40,
  'operator-push': 40,
  strike: 40,
  advisory: 40,
  'issue-write': 40,
} as const satisfies Record<string, number>;

export type GitHubEventKind = keyof typeof GITHUB_EVENT_CEILINGS;

export interface GitHubEvent {
  readonly kind: GitHubEventKind;
  /** What it is about: an issue id, or a repository. */
  readonly subject: string;
  /** What it sent so far. */
  requests: number;
  ended: boolean;
}

const openEvent = new AsyncLocalStorage<GitHubEvent>();

/** The event around the running code; null without one, and once its function ended. */
export function currentGitHubEvent(): GitHubEvent | null {
  const event = openEvent.getStore();
  return event && !event.ended ? event : null;
}

export async function withGitHubEvent<T>(kind: GitHubEventKind, subject: string, run: () => T | Promise<T>): Promise<T> {
  if (currentGitHubEvent()) return run();
  const event: GitHubEvent = { kind, subject, requests: 0, ended: false };
  try {
    return await openEvent.run(event, run);
  } finally {
    event.ended = true;
    if (event.requests > 0) {
      await recordGitHubEvent({
        kind, subject, requests: event.requests, ceiling: GITHUB_EVENT_CEILINGS[kind], endedAt: Date.now(), from: gitHubBudgetDoor()?.from ?? 'other',
      });
    }
  }
}

/** Adds what one call of the event sent. The first call above the ceiling is named once. */
export function addToGitHubEvent(event: GitHubEvent, requests: number): void {
  if (event.ended) return;
  const ceiling = GITHUB_EVENT_CEILINGS[event.kind];
  const wasBelow = event.requests <= ceiling;
  event.requests += requests;
  // A person reads what a `pan` command prints, and this is nothing that they can change.
  if (wasBelow && event.requests > ceiling && defaultNetworkLane() !== 'foreground') {
    console.log(`[github-budget] ${event.kind} ${event.subject} sent ${event.requests} requests, and its ceiling is ${ceiling}`);
  }
}
