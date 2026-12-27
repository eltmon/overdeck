/**
 * PAN-7624: compares the watched pull requests with their watches as soon as
 * the local GitHub state changed, by the signal that wakes the waits.
 *
 * A look compares all of them at once. It reads only the local state, so it
 * costs no request; the last check before "checks passed" is the one read of
 * GitHub it may cause, and only for a commit that not all were told about. That one waits until the visible checks stayed passed for
 * a moment, and is made once a minute at most for each pull request. A watch whose pull request the local state does not hold
 * is left to the minute sweep (`pull-request-sync-service.ts`).
 *
 * One timer keeps the earliest wanted look: a second after a change, a minute
 * later for what no event will end, else five minutes later, which finds a
 * change whose event was lost. Looks never overlap: an old snapshot stored
 * after a new one would send the same message twice.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { gitHubLocalState, whenGitHubKnown } from '../../../lib/github-state/local-state.js';
import { rowFromLocal } from '../../../lib/overdeck/pr-listing-local.js';
import type { GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import { githubStateSource, repoChangeKey, type GitHubStateSource } from './github-wait/sources.js';
import { confirmChecks, type ConfirmChecks } from './pr-checks-confirm.js';
import { confirmWatchedChecks, watchedSnapshot, type WatchPassDeps } from './pull-request-sync-service.js';
import { keyString, listWatchedPullRequestKeys, notifyPullRequestWatches, type WatchedPullRequestSnapshot } from './pull-request-watch-notifier.js';

/** From a change to its look, so that changes that come together give one message. */
export const WATCH_SETTLE_MS = 1_000;
/** To the next look at what no event will end. */
export const WATCH_RETRY_MS = 60_000;
export const WATCH_SLOW_LOOK_MS = 5 * 60_000;
/** GitHub creates a job when the jobs it needs end, so for a moment every visible check has passed. */
export const WATCH_GREEN_SETTLE_MS = 5_000;

export interface WatchLookDeps {
  notify?: WatchPassDeps['notify'];
  confirmChecks?: ConfirmChecks;
  source?: () => GitHubStateSource;
}

/** What the looks saw of a pull request whose visible checks passed. */
interface Passed {
  sha: string | null | undefined;
  /** Since when they are passed on this head; null while they are not. */
  since: number | null;
  /** When the last check was made. */
  askedAt: number;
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
  const passed = new Map<string, Passed>();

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

  /**
   * Whether the last check of this pull request is made now. If not, its snapshot says what this look can tell about it:
   * nothing while the checks passed only just, because a stored `pending` would hide that they had failed before.
   */
  const isAskedNow = (id: string, toldHead: string | null, sha: Passed['sha'], snapshots: Map<string, WatchedPullRequestSnapshot>, now: number): boolean => {
    const snapshot = snapshots.get(id);
    const last = passed.get(id);
    if (snapshot?.state !== 'open' || snapshot.checks !== 'green') {
      if (last) last.since = null;
      return false;
    }
    // All were told about this commit (PAN-7641). Unconfirmed, for one who began to watch meanwhile.
    if (toldHead !== null && toldHead === sha) {
      snapshots.set(id, { ...snapshot, checks: 'pending', unconfirmed: true });
      return false;
    }
    const since = last && last.sha === sha ? last.since ?? now : now;
    const askedAt = last?.askedAt ?? -Infinity;
    passed.set(id, { sha, since, askedAt });
    if (now - since < WATCH_GREEN_SETTLE_MS) {
      snapshots.delete(id);
      lookBy(since + WATCH_GREEN_SETTLE_MS);
      return false;
    }
    if (now - askedAt >= WATCH_RETRY_MS) return true;
    snapshots.set(id, { ...snapshot, checks: 'pending', unconfirmed: true });
    lookBy(askedAt + WATCH_RETRY_MS);
    return false;
  };

  const look = async (): Promise<void> => {
    const keys = (await listWatchedPullRequestKeys()).filter((key) => key.host === 'github.com');
    if (stopped) return;
    const watched = new Set(keys.map(keyString));
    for (const id of passed.keys()) if (!watched.has(id)) passed.delete(id);
    subscribeTo(new Set(keys.map((key) => key.repository.toLowerCase())));
    const local = gitHubLocalState();
    if (!local || keys.length === 0) return;

    const now = Date.now();
    const snapshots = new Map<string, WatchedPullRequestSnapshot>();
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
    const asked = keys.filter((key) => isAskedNow(keyString(key), key.toldHead, rows.get(keyString(key))?.headRefOid, snapshots, now));
    if (asked.length > 0) {
      const green = new Set<string>();
      const noteAskedAt = (at: number) => asked.forEach((key) => { passed.get(keyString(key))!.askedAt = at; });
      noteAskedAt(now);
      await confirmWatchedChecks({ snapshots, rows }, asked, async (key, row, snapshot, onUnread) => {
        const answer = await confirm(key, row, snapshot, onUnread);
        if (answer.checks === 'green') green.add(keyString(key));
        return answer;
      });
      // From the end: a minute after its start, the confirmer still answers with a read that failed.
      const askedAt = Date.now();
      noteAskedAt(askedAt);
      // Pending or cut off, and no event may come that ends it.
      if (asked.some((key) => !green.has(keyString(key)))) lookBy(askedAt + WATCH_RETRY_MS);
    }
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
