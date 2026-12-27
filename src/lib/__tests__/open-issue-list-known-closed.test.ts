/** PAN-7621: 200 tickets that GitHub named closed are not asked about again because another one changed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ISSUE_CHECK_MS, noteIssueEvent, resetIssueEventsForTests } from '../github-state/issue-events.js';
import { setKnownClosedStore } from '../known-closed-issues.js';
import { COUNT_SETTLES_MS, isProvenComplete, repositoryIssues, restsOnProven, setOpenIssueListStore } from '../open-issue-list.js';
import { enableIssueStateCache, listIssueStatesCached } from '../pipeline-membership-gather.js';

const CLOSED = Array.from({ length: 200 }, (_, index) => index + 1);
const T0 = Date.parse('2026-12-27T12:00:00Z');
const iso = () => new Date(Date.now()).toISOString();
/** The open tickets on GitHub. */
let github: Map<number, string[]>;
/** How many more GitHub counts than it names. */
let countAhead: number;
let mark: string;
let stopCache: () => void;
/** Changed on GitHub since the last question. */
let changed: Set<number>;

const ask = vi.fn(async (_repository: string, { since }: { since: number | null }) => {
  const rows = since === null ? [...github].map(([number, labels]) => ({ number, state: 'open' as const, labels }))
    : [...changed].map((number) => ({ number, state: github.has(number) ? 'open' as const : 'closed' as const, labels: github.get(number) ?? [] }));
  changed = new Set();
  return { since, issues: rows, labelled: since === null ? rows : undefined, openCount: github.size + countAhead, merged: { heads: [], since: null }, readAt: Date.now(), mark };
});
const byNumber = vi.fn(async (_owner: string, _repo: string, numbers: number[]) => numbers.map((number) => ({ number, state: github.has(number) ? 'open' as const : 'closed' as const })));

/** One gather: the open tickets, and the state of the 200 as the pipeline takes it. */
async function gather() {
  byNumber.mockClear();
  const { open } = await repositoryIssues('o', 'r', { mark: () => mark, ask: ask as never });
  const shownOpen = new Set(open.map(({ number }) => number));
  const unknown = CLOSED.filter((number) => !shownOpen.has(number));
  const states = await listIssueStatesCached('o', 'r', unknown, byNumber, Date.now(), { numbers: [...shownOpen], restsOnProven: restsOnProven(open) });
  return { open: shownOpen, closed: states.filter(({ state }) => state === 'closed').length, asked: byNumber.mock.calls.flatMap(([, , numbers]) => numbers), proven: isProvenComplete(open) };
}
/** A ticket changes on GitHub. Its event comes only when it is not lost. */
function change(number: number, labels: string[] | null, { lost = false } = {}): void {
  if (labels) github.set(number, labels); else github.delete(number);
  changed.add(number);
  mark = iso();
  if (!lost) noteIssueEvent('o/r', { number, updated_at: mark, state: labels ? 'open' : 'closed', labels: (labels ?? []).map((name) => ({ name })), title: 't' } as never, false);
}
const wait = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 });
  resetIssueEventsForTests(T0 - 60_000);
  const store = new Map<string, unknown>();
  const kept = { getStale: (tracker: string, key: string) => (store.has(`${tracker}/${key}`) ? { data: store.get(`${tracker}/${key}`) } : null), set: (tracker: string, key: string, data: unknown) => void store.set(`${tracker}/${key}`, data) };
  setKnownClosedStore(kept);
  setOpenIssueListStore(kept);
  stopCache = enableIssueStateCache();
  [github, changed, countAhead, mark] = [new Map([[900, []], [901, ['planning']]]), new Set(), 0, iso()];
  ask.mockClear();
  expect(await gather()).toMatchObject({ asked: CLOSED, closed: 200, proven: true }); // GitHub names them closed, once.
  wait(31 * 60_000); // Longer than the states are kept in memory.
});
afterEach(() => {
  stopCache();
  setKnownClosedStore(null);
  setOpenIssueListStore(null);
  vi.useRealTimers();
});

describe('200 tickets that GitHub named closed', () => {
  it('are not asked about when an event changed another ticket', async () => {
    change(900, ['planning']);
    expect(await gather()).toMatchObject({ asked: [], closed: 200, proven: false });
  });

  it('are not asked about while GitHub counts one open ticket more than it names', async () => {
    change(900, ['planning'], { lost: true });
    countAhead = 1;
    expect(await gather()).toMatchObject({ asked: [], closed: 200, proven: false });
    wait(COUNT_SETTLES_MS - 1);
    mark = iso();
    expect((await gather()).asked).toEqual([]);
  });

  it('are not asked about after an answer that fits', async () => {
    change(900, ['planning'], { lost: true });
    expect(await gather()).toMatchObject({ asked: [], closed: 200, proven: true });
  });

  it('one that an event names open is shown as open', async () => {
    change(7, []);
    const { open, asked } = await gather();
    expect(open.has(7)).toBe(true);
    expect(asked).toEqual([]);
  });

  it('one that was reopened, and whose event was lost behind another, is shown as open after 15 minutes', async () => {
    change(7, [], { lost: true });
    wait(1_000);
    change(900, ['planning']);
    expect((await gather()).open.has(7)).toBe(false);
    wait(ISSUE_CHECK_MS);
    expect((await gather()).open.has(7)).toBe(true);
  });
});

it('a ticket that GitHub never named closed is asked about', async () => {
  change(900, ['planning']);
  const { open } = await repositoryIssues('o', 'r', { mark: () => mark, ask: ask as never });
  byNumber.mockClear();
  await listIssueStatesCached('o', 'r', [500], byNumber, Date.now(), { numbers: open.map(({ number }) => number), restsOnProven: restsOnProven(open) });
  expect(byNumber).toHaveBeenCalledWith('o', 'r', [500]);
});

it('all are asked about when the first list lacks tickets that GitHub counts: it rests on nothing', async () => {
  setOpenIssueListStore(null);
  countAhead = 1;
  expect(await gather()).toMatchObject({ asked: CLOSED, proven: false });
});
