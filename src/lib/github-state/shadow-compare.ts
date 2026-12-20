/**
 * PAN-6698 WI-15: does the store say what today's readers say? Each PR listing
 * that settles, and the read model's CI head, is compared with the store. It
 * reads memory only, and changes nothing but its own counts.
 *
 * The store may trail a fresh listing: a webhook takes seconds, and a
 * repository without webhooks is read on an interval. So a difference counts as
 * unexplained only when the same two values still disagree after the store has
 * had its full interval to catch up. One that goes away sooner is `late`.
 */
import { isAdvisoryCheckName } from '../advisory-checks.js';
import { checksState } from '../ci/checks-rule.js';
import { toReviewState } from '../overdeck/derived-issue-state.js';
import type { GhPrRow } from '../overdeck/pr-listing.js';
import { IDLE_LIST_MS, REPAIR_MS, REVIEW_BATCH_DELAY_MS, REVIEW_BATCH_SPACING_MS, SETTLED_CHECKS_MS } from './reader.js';
import type { SoakCounts, SoakDivergence } from './soak-log.js';
import type { GitHubStateStore } from './store.js';

const MINUTE = 60_000;
/** A listing that took longer than this to arrive is too old to judge by. */
const MAX_LISTING_AGE_MS = MINUTE;
/** `gh pr list` returns at most this many rows, so an absent PR may only be cut off. */
const LISTING_LIMIT = 100;

type Field = 'state' | 'headSha' | 'mergeable' | 'reviewState' | 'checks' | 'ciHead' | 'ciSuite';

/** How long the store may trail, by the D-6 cadence plus a minute. */
function allowanceMs(field: Field, webhooks: boolean): number {
  if (field === 'reviewState') return REVIEW_BATCH_SPACING_MS + REVIEW_BATCH_DELAY_MS + MINUTE;
  if (field === 'ciHead' || field === 'ciSuite') return webhooks ? 2 * MINUTE : REPAIR_MS + MINUTE;
  if (field === 'mergeable') return 2 * MINUTE;
  if (webhooks) return MINUTE;
  return field === 'checks' ? SETTLED_CHECKS_MS + MINUTE : IDLE_LIST_MS + MINUTE;
}

interface Disagreement {
  listing: string;
  store: string;
  since: number;
  counted: boolean;
}

export interface OpenListing {
  repository: string;
  rows: readonly GhPrRow[];
  /** When the read was sent (ms). */
  startedAt: number;
}

export interface CiFacts {
  headSha: string;
  /** When this side learned of its head, or last changed (ms). */
  at: number;
  /** `at`: GitHub's time of the suite's state (ms). */
  suites: Readonly<Record<string, { status: string; conclusion: string | null; at: number }>>;
}

const none = (): SoakCounts => ({ compared: 0, late: 0, unexplained: 0, uncovered: {} });

export class ShadowComparison {
  readonly #store: GitHubStateStore;
  readonly #onUnexplained: (divergence: SoakDivergence) => void;
  /** By subject, then field. */
  readonly #open = new Map<string, Map<Field, Disagreement>>();
  #counts = none();

  constructor(store: GitHubStateStore, onUnexplained: (divergence: SoakDivergence) => void) {
    this.#store = store;
    this.#onUnexplained = onUnexplained;
  }

  /** The counts since the last call. */
  takeCounts(): SoakCounts {
    const counts = this.#counts;
    this.#counts = none();
    return counts;
  }

  comparePullRequests({ repository, rows, startedAt }: OpenListing, webhooks: boolean, now: number = Date.now()): void {
    if (now - startedAt > MAX_LISTING_AGE_MS) return;
    if (!this.#store.isSeeded(repository)) {
      this.#uncovered('unseeded', rows.length);
      return;
    }
    const seen = new Set<string>();
    const compare = (number: number, field: Field, listing: string, store: string) => {
      this.#compare(`${repository}#${number}`, field, listing, store, allowanceMs(field, webhooks), now);
    };

    for (const row of rows) {
      if (row.number === undefined) continue;
      seen.add(`${repository}#${row.number}`);
      const record = this.#store.getPrByNumber(repository, row.number);
      // The store changed after the listing was asked: the listing is the older of the two.
      if (record && record.changedAt > startedAt) continue;
      compare(row.number, 'state', 'open', record?.state ?? 'missing');
      if (record?.state !== 'open') continue;
      compare(row.number, 'headSha', row.headRefOid ?? 'none', record.headSha ?? 'none');
      if (row.headRefOid !== record.headSha) continue;

      const mergeable = row.mergeable === 'MERGEABLE' ? true : row.mergeable === 'CONFLICTING' ? false : null;
      if (mergeable !== null) {
        if (record.mergeable === null) this.#uncovered('mergeable');
        else compare(row.number, 'mergeable', String(mergeable), String(record.mergeable));
      }
      if (record.reviewDecision === undefined) {
        this.#uncovered('reviewState');
      } else {
        compare(row.number, 'reviewState', toReviewState(row.reviewDecision, (row.reviewRequests?.length ?? 0) > 0), this.#store.toSnapshot(record).reviewState);
      }
      if (row.statusCheckRollup === undefined || !this.#store.checksFreshness(repository, record.headSha!)?.complete) {
        this.#uncovered('checks');
      } else {
        // The store leaves advisory checks out, so the listing's are left out here.
        compare(row.number, 'checks', checksState(row.statusCheckRollup.filter((check) => !isAdvisoryCheckName(check.name ?? check.context))), record.checks);
      }
    }
    for (const record of this.#store.listOpenPrs(repository)) {
      const subject = `${repository}#${record.key.number}`;
      if (seen.has(subject) || rows.length >= LISTING_LIMIT || record.changedAt > startedAt) continue;
      seen.add(subject);
      compare(record.key.number, 'state', 'not open', 'open');
    }
    // Neither side calls these open any more.
    for (const subject of this.#open.keys()) {
      if (subject.startsWith(`${repository}#`) && !seen.has(subject)) this.#open.delete(subject);
    }
  }

  /**
   * `store` is null while the store has not read the branch's CI workflow. The
   * read model hears of a new head only when one of its suites ends, or from
   * its 15-minute refill, so the store is often the newer of the two.
   */
  compareCi(subject: string, live: CiFacts, store: CiFacts | null, webhooks: boolean, now: number = Date.now()): void {
    if (store === null) {
      this.#uncovered('ci');
      return;
    }
    if (live.headSha !== store.headSha && store.at > live.at) return;
    this.#compare(subject, 'ciHead', live.headSha, store.headSha, allowanceMs('ciHead', webhooks), now);
    if (live.headSha !== store.headSha) return;
    // GitHub has several words for a run that has not finished, and a suite and its workflow run use different ones (PAN-6900).
    const verdict = (suite: CiFacts['suites'][string]) => (suite.status === 'completed' ? suite.conclusion ?? 'completed' : 'unfinished');
    const common = Object.keys(live.suites).filter((id) => {
      const held = store.suites[id];
      return held !== undefined && (verdict(held) === verdict(live.suites[id]!) || held.at <= live.suites[id]!.at);
    }).sort();
    const state = (ci: CiFacts) => common.map((id) => `${id}:${verdict(ci.suites[id]!)}`).join(',');
    this.#compare(subject, 'ciSuite', state(live), state(store), allowanceMs('ciSuite', webhooks), now);
  }

  #uncovered(field: string, count = 1): void {
    if (count > 0) this.#counts.uncovered[field] = (this.#counts.uncovered[field] ?? 0) + count;
  }

  #compare(subject: string, field: Field, listing: string, store: string, allowance: number, now: number): void {
    this.#counts.compared += 1;
    const fields = this.#open.get(subject) ?? new Map<Field, Disagreement>();
    const before = fields.get(field);
    if (before && !before.counted && (before.listing !== listing || before.store !== store)) {
      this.#counts.late += 1;
      const seconds = Math.round((now - before.since) / 1_000);
      console.log(`[github-state] divergence ${subject} ${field} listing=${before.listing} store=${before.store} settled within ${seconds} s`);
    }
    if (listing === store) {
      fields.delete(field);
      if (fields.size === 0) this.#open.delete(subject);
      return;
    }
    if (!before || before.listing !== listing || before.store !== store) {
      fields.set(field, { listing, store, since: now, counted: false });
      this.#open.set(subject, fields);
      return;
    }
    if (before.counted || now - before.since < allowance) return;
    before.counted = true;
    this.#counts.unexplained += 1;
    console.warn(`[github-state] divergence ${subject} ${field} listing=${listing} store=${store}`);
    this.#onUnexplained({ ts: new Date(now).toISOString(), kind: 'divergence', subject, field, listing, store });
  }
}
