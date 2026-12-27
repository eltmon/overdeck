/**
 * PAN-7624: compares the watched pull requests with their watches as soon as
 * the local GitHub state changed, by the signal that wakes the waits.
 *
 * A look compares all of them at once. It reads only the local state, so it
 * costs no request; the last check before "checks passed" is the one read of
 * GitHub it may cause. A watch whose pull request the local state does not hold
 * is left to the minute sweep (`pull-request-sync-service.ts`).
 *
 * One timer keeps the earliest wanted look: a second after a change, a minute
 * later for what no event will end, else five minutes later, which finds a
 * change whose event was lost. Looks never overlap: an old snapshot stored
 * after a new one would send the same message twice.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PullRequestSnapshot } from '@overdeck/contracts';

import { gitHubLocalState, whenGitHubKnown } from '../../../lib/github-state/local-state.js';
import { rowFromLocal } from '../../../lib/overdeck/pr-listing-local.js';
import type { GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import { githubStateSource, repoChangeKey, type GitHubStateSource } from './github-wait/sources.js';
import { confirmChecks, type ConfirmChecks } from './pr-checks-confirm.js';
import { confirmWatchedChecks, watchedSnapshot, type WatchPassDeps } from './pull-request-sync-service.js';
import { keyString, listWatchedPullRequestKeys, notifyPullRequestWatches } from './pull-request-watch-notifier.js';

/** From a change to its look, so that changes that come together give one message. */
export const WATCH_SETTLE_MS = 1_000;
/** To the next look at what no event will end. */
export const WATCH_RETRY_MS = 60_000;
export const WATCH_SLOW_LOOK_MS = 5 * 60_000;

export interface WatchLookDeps {
  notify?: WatchPassDeps['notify'];
  confirmChecks?: ConfirmChecks;
  source?: () => GitHubStateSource;
}

let lookNow: (() => void) | null = null;

/** A watch was added in this process. Does nothing while no looks run. */
export function lookAtWatchesSoon(): void {
  lookNow?.();
}

/** Returns the stop function. */
export function startPullRequestWatchLooks(deps: WatchLookDeps = {}): () => void {
  const notify = deps.notify ?? ((snapshots) => notifyPullRequestWatches(snapshots));
  const confirm = deps.confirmChecks ?? confirmChecks;
  const currentSource = deps.source ?? githubStateSource;
  // A timer keeps the context of whoever armed it, and a look is not asked for by the event that woke it.
  const inOwnContext = AsyncLocalStorage.snapshot();
  let timer: NodeJS.Timeout | null = null;
  let wantedAt = Infinity;
  let looking = false;
  let stopped = false;
  let source: GitHubStateSource | null = null;
  const subscriptions = new Map<string, () => void>();

  const arm = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void inOwnContext(run), Math.max(0, wantedAt - Date.now()));
    timer.unref?.();
  };
  const lookBy = (at: number): void => {
    if (stopped || at >= wantedAt) return;
    wantedAt = at;
    // The end of the running look arms the timer.
    if (!looking) arm();
  };

  const unsubscribeAll = (): void => {
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  };
  const subscribeTo = (repositories: ReadonlySet<string>): void => {
    const next = currentSource();
    // The state service replaces the source when it starts, and the old one hears nothing of the store.
    if (next !== source) unsubscribeAll();
    source = next;
    for (const [repository, unsubscribe] of subscriptions) {
      if (repositories.has(repository)) continue;
      unsubscribe();
      subscriptions.delete(repository);
    }
    for (const repository of repositories) {
      if (!subscriptions.has(repository)) subscriptions.set(repository, next.onChange(repoChangeKey(repository), () => lookBy(Date.now() + WATCH_SETTLE_MS)));
    }
  };

  const look = async (): Promise<void> => {
    const keys = (await listWatchedPullRequestKeys()).filter((key) => key.host === 'github.com');
    if (stopped) return;
    subscribeTo(new Set(keys.map((key) => key.repository.toLowerCase())));
    const local = gitHubLocalState();
    if (!local || keys.length === 0) return;

    const now = Date.now();
    const snapshots = new Map<string, PullRequestSnapshot>();
    const rows = new Map<string, GhPrRow>();
    for (const key of keys) {
      const held = local.pullRequest(key.repository, key.number);
      const row = held && rowFromLocal(key.repository, held.value);
      const snapshot = row && watchedSnapshot(row, new Date(now).toISOString());
      if (!snapshot) {
        // Not held, or nobody read its checks yet.
        lookBy(now + WATCH_RETRY_MS);
        continue;
      }
      snapshots.set(keyString(key), snapshot);
      rows.set(keyString(key), row);
    }
    await confirmWatchedChecks({ snapshots, rows }, keys, confirm);
    // Also without a snapshot: it removes the watches whose agent is gone.
    if (!stopped) await notify(snapshots);
  };

  const run = async (): Promise<void> => {
    looking = true;
    wantedAt = Infinity;
    try {
      await look();
    } catch (error) {
      console.warn(`[pr-watch] look failed: ${error instanceof Error ? error.message : String(error)}`);
      lookBy(Date.now() + WATCH_RETRY_MS);
    } finally {
      lookBy(Date.now() + WATCH_SLOW_LOOK_MS);
      looking = false;
      if (!stopped) arm();
    }
  };

  const now = (): void => lookBy(Date.now());
  lookNow = now;
  now();
  // The change that a restart missed. When the first answer takes too long, only the retry finds it.
  whenGitHubKnown(now);

  return () => {
    stopped = true;
    if (lookNow === now) lookNow = null;
    if (timer) clearTimeout(timer);
    unsubscribeAll();
  };
}
