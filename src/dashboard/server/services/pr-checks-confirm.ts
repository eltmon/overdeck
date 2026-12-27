/**
 * PAN-6339: confirms "checks passed" for the PRs somebody watches or waits on.
 * The PR listing feeds boards too and stays a rows-only read; a watch notice
 * or a wait outcome goes through here first. A confirmed head is not read
 * again until its check rows change, and one PR is read at most every
 * `CONFIRM_SPACING_MS`, however many waits share it and whatever changed.
 */
import { AsyncResource } from 'node:async_hooks';
import type { PullRequestKey, PullRequestSnapshot } from '@overdeck/contracts';

import type { ChecksState } from '../../../lib/ci/checks-rule.js';
import { confirmedChecksState, rowsWouldPass, type HeadChecksGhApi } from '../../../lib/ci/head-checks.js';
import { createPromiseConcurrencyLimiter } from '../../../lib/concurrency.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { currentNetworkLane, withNetworkLane } from '../../../lib/network/network-call.js';
import type { GhPrRow } from '../../../lib/overdeck/pr-listing.js';

export const CONFIRM_SPACING_MS = 10_000;
/** After a failed read. */
export const CONFIRM_RETRY_MS = 60_000;
/** PAN-7396: the longest wait before rows that did not change are confirmed again; it doubles with each `pending`. */
export const CONFIRM_MAX_SPACING_MS = 5 * 60_000;
/** PRs confirmed at once; the others queue. */
export const CONFIRM_CONCURRENCY = 8;

/** `onUnread`: the `pending` of this answer says nothing, because GitHub was not asked, or did not answer (PAN-7624). */
export type ConfirmChecks = (key: PullRequestKey, row: GhPrRow, snapshot: PullRequestSnapshot, onUnread?: () => void) => Promise<PullRequestSnapshot>;

interface Confirmation {
  /** The head and its rows; anything else is another question. */
  of: string;
  /** When its read started. */
  at: number;
  /** How often these same rows were read before and did not pass. */
  repeats: number;
  result: Promise<ChecksState | 'unread'>;
  /** The settled `result`; undefined while the read is queued or running. */
  state?: ChecksState | 'unread';
}

function ghApiOn(host: string): HeadChecksGhApi {
  return async (path) => {
    // The host is always named: `GH_HOST` would redirect an unqualified read.
    const { stdout } = await runGh(['api', path, '--hostname', host], { caller: 'ci-repair', timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout) as unknown;
  };
}

/** The snapshot with its `green` confirmed, or `pending` while it is not. A failed read is pending, never green. */
export function createChecksConfirmer(ghApiFor: (host: string) => HeadChecksGhApi = ghApiOn): ConfirmChecks {
  const confirmations = new Map<string, Confirmation>();
  const limit = createPromiseConcurrencyLimiter(CONFIRM_CONCURRENCY);
  return async (key, row, snapshot, onUnread) => {
    const rows = row.statusCheckRollup;
    // A merged or closed PR's checks no longer change, and its listing row carries none.
    if (snapshot.state !== 'open' || rows === undefined || !rowsWouldPass(rows)) return snapshot;

    const answer = (state: ChecksState | 'unread') => {
      if (state === 'unread') onUnread?.();
      return { ...snapshot, checks: state === 'unread' ? 'pending' as const : state };
    };

    const id = `${key.host}/${key.repository}#${key.number}`.toLowerCase();
    const of = JSON.stringify([row.headRefOid, snapshot.mergeable, rows]);
    const last = confirmations.get(id);
    if (last) {
      const same = last.of === of;
      const mayReadAgain = last.state !== undefined && !(same && last.state === 'green')
        && Date.now() - last.at >= (last.state === 'unread' ? CONFIRM_RETRY_MS
          : same ? Math.min(CONFIRM_SPACING_MS * 2 ** last.repeats, CONFIRM_MAX_SPACING_MS) : CONFIRM_SPACING_MS);
      // PAN-6867: other rows are another question, so they get no old answer, but they do not buy an earlier read either.
      if (!mayReadAgain) return answer(same ? await last.result : 'unread');
    }

    const head = { repository: key.repository, number: key.number, sha: row.headRefOid, mergeable: snapshot.mergeable };
    // Built first: the limiter may start the read, which stamps `at`, before it returns.
    const current = { of, at: Date.now(), repeats: last?.of === of ? last.repeats + 1 : 0 } as Confirmation;
    // PAN-7396: somebody waits for this answer, so low-data mode lets it through; the spacing above bounds it.
    const lane = currentNetworkLane() === 'foreground' ? 'foreground' : 'pulse';
    // Bound: a queued one starts when another ends, and would run as whoever asked for that one (PAN-7561).
    current.result = limit(AsyncResource.bind(() => {
      current.at = Date.now();
      return withNetworkLane(lane, () => confirmedChecksState(rows, head, ghApiFor(key.host)));
    })).catch((error: unknown) => {
      console.warn(`[pr-checks] ${id}: could not confirm the checks: ${error instanceof Error ? error.message : String(error)}`);
      return 'unread' as const;
    }).then((state) => (current.state = state));
    confirmations.set(id, current);
    return answer(await current.result);
  };
}

/** The process's one confirmer, so the watch sweep and every wait share its reads. */
export const confirmChecks: ConfirmChecks = createChecksConfirmer();
