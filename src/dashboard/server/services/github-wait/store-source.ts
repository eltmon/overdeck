/**
 * PAN-6698 WI-14, PAN-7396: PR and CI answers from the GitHub state store,
 * while `github_reader.mode` is `serve`. For a tracked repository nothing here
 * falls back to a listing: what the store does not know is asked for through
 * the reader, or is unavailable. Another repository, and a PR that finished
 * long ago, are read alone by the existing source. "Checks passed" is confirmed
 * as it is there (PAN-6339).
 */
import type { PrStateView, PullRequestKey } from '@overdeck/contracts';

import type { InterestSet } from '../../../../lib/github-state/interest.js';
import type { GitHubStateReader } from '../../../../lib/github-state/reader.js';
import type { GitHubStateStore } from '../../../../lib/github-state/store.js';
import type { PrRecord } from '../../../../lib/github-state/types.js';
import { isDeliberate } from '../../../../lib/network/network-call.js';
import { confirmChecks, type ConfirmChecks } from '../pr-checks-confirm.js';
import { type GitHubStateSource, GitHubStateUnavailable } from './sources.js';

/** The stored view of a PR, its `green` not confirmed. */
export function prViewOf(store: GitHubStateStore, record: PrRecord): PrStateView {
  const { key, headSha, version } = record;
  return { key: { ...key }, snapshot: store.toSnapshot(record), headSha, version, observedAt: new Date(record.observedAt).toISOString() };
}

const PR_KEY = /^pr:github\.com\/([^#]+)#(\d+)$/;
const CI_KEY = /^ci:([^@]+)@/;

export type StoreReader = Pick<GitHubStateReader, 'tracks' | 'refresh' | 'view' | 'wantChecks' | 'wantCi' | 'hold' | 'holdAsked'>;

export function storeSource(
  store: GitHubStateStore,
  interest: InterestSet,
  reader: StoreReader,
  existing: GitHubStateSource,
  confirm: ConfirmChecks = confirmChecks,
): GitHubStateSource {
  return {
    ...existing,
    async readPr(key: PullRequestKey) {
      const { repository, number } = key;
      if (key.host.toLowerCase() !== 'github.com' || !reader.tracks(repository)) return existing.readPr(key);
      if (!store.isSeeded(repository)) await reader.refresh(repository);
      if (!store.isSeeded(repository)) throw new GitHubStateUnavailable(`GitHub has not answered for ${repository} since the dashboard started`);
      let record = store.getPrByNumber(repository, number);
      if (!record) return existing.readPr(key);
      const { open = null, own = null } = reader.view(repository) ?? {};
      if (record.state === 'open' && !(open ?? own)?.value.some((pr) => pr.key.number === number)) {
        // Of more than 1000 open ones only the own ones are listed, so this one can be open (PAN-7902).
        if (!open && own) return existing.readPr(key);
        throw new GitHubStateUnavailable(`${repository}#${number} is no longer open, and GitHub has not said yet what became of it`);
      }
      if (record.state === 'open' && record.headSha !== null && !store.checksFreshness(repository, record.headSha)?.complete) {
        await reader.wantChecks(repository, number);
        record = store.getPrByNumber(repository, number) ?? record;
      }
      // Checks that were not read are `pending` here, which no wait takes for a result.
      const view = prViewOf(store, record);
      const row = { number, headRefOid: record.headSha, statusCheckRollup: store.checkRows(record) };
      return { ...view, snapshot: await confirm(view.key, row, view.snapshot) };
    },
    async readCi(repository, branch, sha) {
      if (reader.tracks(repository)) await reader.wantCi(repository);
      return existing.readCi(repository, branch, sha);
    },
    onChange(key, listener) {
      const stops = [store.onChange(key, listener), existing.onChange(key, listener)];
      return () => stops.forEach((stop) => stop());
    },
    holdInterest(key) {
      // Before the other holds, because they wake the reader. A watch or the Deacon asks for nothing (PAN-7557).
      const asked = isDeliberate();
      const match = PR_KEY.exec(key);
      if (match) {
        const number = Number(match[2]);
        const holds = [...(asked ? [reader.holdAsked(match[1]!, `checks #${number}`)] : []), interest.hold(match[1]!, number)];
        return () => holds.forEach((release) => release());
      }
      const repository = CI_KEY.exec(key)?.[1];
      const tracked = repository && reader.tracks(repository) ? repository : null;
      const releases = [existing.holdInterest(key), ...(tracked && asked ? [reader.holdAsked(tracked, 'ci')] : []), ...(tracked ? [reader.hold(tracked)] : [])];
      return () => releases.forEach((release) => release());
    },
  };
}
