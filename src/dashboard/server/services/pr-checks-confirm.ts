/**
 * PAN-6339: confirms "checks passed" for the PRs somebody watches or waits on.
 * The PR listing feeds boards too and stays a rows-only read; a watch notice
 * or a wait outcome goes through here first. A confirmed head is not read
 * again until its check rows change, and an undecided one is read at most
 * every `CONFIRM_SPACING_MS`, however many waits share it.
 */
import type { PullRequestKey, PullRequestSnapshot } from '@overdeck/contracts';

import type { ChecksState } from '../../../lib/ci/checks-rule.js';
import { confirmedChecksState, rowsWouldPass, type HeadChecksGhApi } from '../../../lib/ci/head-checks.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import type { GhPrRow } from '../../../lib/overdeck/pr-listing.js';

export const CONFIRM_SPACING_MS = 10_000;
/** After a failed read. */
export const CONFIRM_RETRY_MS = 60_000;

export type ConfirmChecks = (key: PullRequestKey, row: GhPrRow, snapshot: PullRequestSnapshot) => Promise<PullRequestSnapshot>;

interface Confirmation {
  /** The head and its rows; anything else is another question. */
  of: string;
  at: number;
  result: Promise<ChecksState | 'unread'>;
}

function ghApiOn(host: string): HeadChecksGhApi {
  return async (path) => {
    const args = ['api', path, ...(host === 'github.com' ? [] : ['--hostname', host])];
    const { stdout } = await runGh(args, { caller: 'ci-repair', timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout) as unknown;
  };
}

/** The snapshot with its `green` confirmed, or `pending` while it is not. A failed read is pending, never green. */
export function createChecksConfirmer(ghApiFor: (host: string) => HeadChecksGhApi = ghApiOn): ConfirmChecks {
  const confirmations = new Map<string, Confirmation>();
  return async (key, row, snapshot) => {
    const rows = row.statusCheckRollup;
    // A merged or closed PR's checks no longer change, and its listing row carries none.
    if (snapshot.state !== 'open' || rows === undefined || !rowsWouldPass(rows)) return snapshot;

    const id = `${key.host}/${key.repository}#${key.number}`.toLowerCase();
    const of = JSON.stringify([row.headRefOid, snapshot.mergeable, rows]);
    const last = confirmations.get(id);
    if (last?.of === of) {
      const state = await last.result;
      const keepFor = state === 'green' ? Infinity : state === 'unread' ? CONFIRM_RETRY_MS : CONFIRM_SPACING_MS;
      if (Date.now() - last.at < keepFor) return { ...snapshot, checks: state === 'unread' ? 'pending' : state };
    }
    // Another caller may have started the next read while this one awaited the last.
    let current = confirmations.get(id);
    if (!current || current === last || current.of !== of) {
      const head = { repository: key.repository, sha: row.headRefOid, mergeable: snapshot.mergeable };
      const result = confirmedChecksState(rows, head, ghApiFor(key.host)).catch((error: unknown) => {
        console.warn(`[pr-checks] ${id}: could not confirm the checks: ${error instanceof Error ? error.message : String(error)}`);
        return 'unread' as const;
      });
      current = { of, at: Date.now(), result };
      confirmations.set(id, current);
    }
    const state = await current.result;
    return { ...snapshot, checks: state === 'unread' ? 'pending' : state };
  };
}

/** The process's one confirmer, so the watch sweep and every wait share its reads. */
export const confirmChecks: ConfirmChecks = createChecksConfirmer();
