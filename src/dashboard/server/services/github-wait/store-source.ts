/**
 * PAN-6698 WI-14: pull request waits read from the GitHub state store, used
 * only while `github_reader.mode` is `serve`. A PR the store has not fully read
 * is answered by the existing source. "Checks passed" is confirmed as it is
 * there (PAN-6339). CI needs no second source: in `serve` the reader and the
 * webhook reducers fill the commit ring the existing source reads.
 */
import type { PrStateView, PullRequestKey } from '@overdeck/contracts';

import type { InterestSet } from '../../../../lib/github-state/interest.js';
import type { GitHubStateStore } from '../../../../lib/github-state/store.js';
import type { PrRecord } from '../../../../lib/github-state/types.js';
import { confirmChecks, type ConfirmChecks } from '../pr-checks-confirm.js';
import type { GitHubStateSource } from './sources.js';

/** The stored view of a PR, its `green` not confirmed. */
export function prViewOf(store: GitHubStateStore, record: PrRecord): PrStateView {
  const { key, headSha, version } = record;
  return { key: { ...key }, snapshot: store.toSnapshot(record), headSha, version, observedAt: new Date(record.observedAt).toISOString() };
}

const PR_KEY = /^pr:github\.com\/([^#]+)#(\d+)$/;

export function storeSource(store: GitHubStateStore, interest: InterestSet, existing: GitHubStateSource, confirm: ConfirmChecks = confirmChecks): GitHubStateSource {
  return {
    ...existing,
    async readPr(key: PullRequestKey) {
      const record = store.getPr(key);
      const read = record && store.isSeeded(key.repository)
        && (record.state !== 'open' || (record.headSha !== null && store.checksFreshness(key.repository, record.headSha)?.complete === true));
      if (!read) return existing.readPr(key);
      const view = prViewOf(store, record);
      const row = { number: key.number, headRefOid: record.headSha, statusCheckRollup: store.checkRows(record) };
      return { ...view, snapshot: await confirm(view.key, row, view.snapshot) };
    },
    onChange(key, listener) {
      const stops = [store.onChange(key, listener), existing.onChange(key, listener)];
      return () => stops.forEach((stop) => stop());
    },
    holdInterest(key) {
      const match = PR_KEY.exec(key);
      return match ? interest.hold(match[1]!, Number(match[2])) : existing.holdInterest(key);
    },
  };
}
