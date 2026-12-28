/** PAN-7441: what the close-out's lists are compared by, over the real reader. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { startLocalReader, type LocalReaderWorld } from '../../github-state/__tests__/local-reader-world.js';
import { SimulatedGitHub } from '../../github-state/__tests__/simulated-github.js';
import { NO_ISSUES, setGitHubLocalState } from '../../github-state/local-state.js';
import { localStateFrom } from '../../github-state/local-view.js';
import { resetBreakersForTests } from '../../network/breaker.js';
import { resetNetworkCallsForTests } from '../../network/network-call.js';
import { KnowableSince, issuesMark, searchMark } from '../repository-mark.js';

const REPO = 'o/r';
const ISSUES_AT = '2026-12-25T11:00:00Z';
let github: SimulatedGitHub;
let world: LocalReaderWorld | null;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  github = new SimulatedGitHub();
  world = null;
});
afterEach(() => {
  world?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const marksAfterAPulse = async () => {
  world ??= startLocalReader(github);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  return [issuesMark(REPO), searchMark(REPO)];
};

it('nobody will know them where no GitHub state is served', () => {
  expect([issuesMark(REPO), searchMark(REPO)]).toEqual([undefined, undefined]);
});

it('are not known yet before GitHub answered, and that asks about the repository', () => {
  const refresh = vi.fn(async () => undefined);
  const withdraw = setGitHubLocalState(localStateFrom(() => null, { refresh, hold: () => () => undefined, onChange: () => () => undefined }));
  expect([issuesMark(REPO), searchMark(REPO)]).toEqual([null, null]);
  expect(refresh.mock.calls).toEqual([[{ repository: REPO }], [{ repository: REPO }]]);
  withdraw();
});

it('move with an issue; only the one for the search moves with the default branch', async () => {
  const repository = github.add(REPO);
  expect(await marksAfterAPulse()).toEqual([ISSUES_AT, `${ISSUES_AT} main-1`]);
  repository.head = { sha: 'main-2', rollup: 'SUCCESS' };
  expect(await marksAfterAPulse()).toEqual([ISSUES_AT, `${ISSUES_AT} main-2`]);
  repository.issuesAt = '2026-12-26T12:01:00Z';
  expect(await marksAfterAPulse()).toEqual(['2026-12-26T12:01:00Z', '2026-12-26T12:01:00Z main-2']);
});

it('are fixed for a repository without issues', async () => {
  github.add(REPO, { issuesAt: null });
  const first = await marksAfterAPulse();
  expect(first).toEqual([NO_ISSUES, `${NO_ISSUES} main-1`]);
  expect(await marksAfterAPulse()).toEqual(first);
});

it('tell an empty repository from one whose branch GitHub did not say', async () => {
  const answered = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });
  const refresh = vi.fn(async () => undefined);
  const serve = (finished: unknown[]) => setGitHubLocalState(localStateFrom(() => ({
    open: answered([]), finished: answered(finished as never[]), issuesChangedAt: answered(ISSUES_AT), defaultBranch: null,
  }), { refresh, hold: () => () => undefined, onChange: () => () => undefined }));
  let withdraw = serve([]);
  expect(searchMark(REPO)).toBe(`${ISSUES_AT} none`);
  expect(refresh).not.toHaveBeenCalled();
  withdraw();
  withdraw = serve([{ key: { number: 1 } }]);
  expect(searchMark(REPO)).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  withdraw();
});

it('are not known for a repository that cannot be read', async () => {
  github.add(REPO, { unreadable: 'Resource not accessible' });
  expect(await marksAfterAPulse()).toEqual([null, null]);
});

it('counts from the first look, or from when the repository did not wait for its turn any more (PAN-7683)', () => {
  const since = new KnowableSince();
  expect(since.at('o/r', false, 100, 500)).toBe(100);
  expect(since.at('o/waits', true, 100, 500)).toBe(500);
  expect(since.at('o/waits', true, 100, 900)).toBe(900);
  expect(since.at('o/waits', false, 100, 1_000)).toBe(1_000);
  expect(since.at('o/waits', false, 100, 2_000)).toBe(1_000);
  since.clear();
  expect(since.at('o/waits', false, 100, 2_000)).toBe(100);
});
