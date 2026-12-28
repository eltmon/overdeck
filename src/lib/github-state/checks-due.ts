/** Whether the checks of a pull request's head commit may have changed since they were read (`reader.ts`). */
import { isRunning, quietWait, type GitHubStateReaderDeps, type RepoState } from './reader-state.js';
import type { SavedChecks, SavedState } from './saved.js';
import type { PrRecord } from './types.js';

const MINUTE = 60_000;
/** Checks that webhooks should end, but went quiet. */
export const QUIET_CHECKS_MS = 10 * MINUTE;

/**
 * Whether the head's checks may have changed. A finished check does not move
 * the PR's `updatedAt`, and the rollup hides it while any other check runs,
 * an advisory one included. So as long as something may still run, the checks
 * are read again at each pulse, more and more rarely while nothing changes.
 * A rolled-up failure hides it too: while an advisory check stays failed, a
 * required one can pass on a rerun. So a failure is read again as well, for a
 * pull request somebody waits on every 5 minutes.
 */
export function checksDue(
  state: RepoState, record: PrRecord,
  { deps, saved, touch }: { deps: Pick<GitHubStateReaderDeps, 'store' | 'webhooksArrive' | 'heldPullRequests'>; saved: SavedState; touch: (repository: string) => void },
): boolean {
  const { repository } = state;
  const { store } = deps;
  const { number } = record.key;
  const sha = record.headSha!;
  const seen = state.rollups.get(number);
  const rollup = seen?.sha === sha ? seen.rollup : undefined;
  const known = store.checksFreshness(repository, sha);
  const settle = (checks: SavedChecks) => {
    store.applyChecksRead(repository, sha, checks, Date.now());
    state.checks.set(number, { sha, rollup, at: Date.now(), quiet: 0 });
    touch(repository);
    return false;
  };
  if (!known?.complete) {
    if (rollup === 'none') return settle({ runs: [], statuses: [] });
    const passed = saved[repository]?.passed[sha];
    return rollup === 'success' && passed ? settle(passed) : true;
  }

  const now = Date.now();
  const live = deps.webhooksArrive(repository);
  const last = state.checks.get(number);
  const agrees = rollup === 'success' ? record.checks === 'green' : rollup === 'failure' ? record.checks === 'red' : rollup === 'pending' && record.checks === 'pending';
  if (rollup !== undefined && (last?.sha !== sha || last.rollup !== rollup)) {
    if (!live || !agrees) return true;
    state.checks.set(number, { sha, rollup, at: known.readAt ?? now, quiet: 0 });
  }
  const running = store.checkRows(record).some(isRunning);
  if (!running && (live || rollup === undefined || rollup === 'success' || rollup === 'none')) return false;
  if (live) return now - Math.max(known.readAt ?? 0, known.eventAt ?? 0, record.changedAt) >= QUIET_CHECKS_MS;
  const held = deps.heldPullRequests(repository).includes(number);
  if (held && (running || rollup !== 'failure' || !agrees)) return true;
  return now - (last?.at ?? 0) >= quietWait(held ? 0 : last?.quiet ?? 0);
}
