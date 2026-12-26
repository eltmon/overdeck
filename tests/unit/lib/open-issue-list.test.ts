/** PAN-7251: a kept list plus the changed issues, proven by GitHub's count, instead of every page each time. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isProvenComplete, listOpenIssuesKept, setOpenIssueListStore, type ChangedIssue, type OpenIssue } from '../../../src/lib/open-issue-list.js';

const HOUR = 60 * 60_000;
const rows = new Map<string, unknown>();
const store = {
  getStale: (_tracker: string, key: string) => rows.has(key) ? { data: JSON.parse(JSON.stringify(rows.get(key))) } : null,
  set: vi.fn((_tracker: string, key: string, data: unknown) => { rows.set(key, JSON.parse(JSON.stringify(data))); }),
};

/** GitHub as it is: number to labels of the open issues, and what changed lately. */
let open: Map<number, string[]>;
let changed: ChangedIssue[];
let now: number;
const listAll = vi.fn(async (): Promise<OpenIssue[]> => [...open].map(([number, labels]) => ({ number, labels })));
const listChanged = vi.fn(async (_owner: string, _repo: string, _since: string) => ({ issues: changed, complete: true }));
const count = vi.fn(async () => open.size);
const read = async () => {
  const issues = await listOpenIssuesKept('O', 'r', { listAll, listChanged, count }, () => now);
  return { issues, map: new Map(issues.map(({ number, labels }) => [number, labels])) };
};
const restart = () => { setOpenIssueListStore(store); listAll.mockClear(); listChanged.mockClear(); count.mockClear(); };

beforeEach(async () => {
  rows.clear();
  now = Date.parse('2026-12-24T06:00:00.000Z');
  open = new Map([[1, ['ready']], [2, []], [3, []]]);
  changed = [];
  restart();
  await read();
  expect(listAll).toHaveBeenCalledTimes(1);
  now += HOUR;
  restart();
});
afterEach(() => setOpenIssueListStore(null));

describe('listOpenIssuesKept', () => {
  it('after a restart takes over what was opened, closed, reopened and labelled, without reading every page', async () => {
    open = new Map([[1, ['ready', 'parked']], [3, []], [4, []], [0, []]]);
    changed = [
      { number: 1, state: 'open', labels: ['ready', 'parked'] }, { number: 2, state: 'closed', labels: [] },
      { number: 4, state: 'open', labels: [] }, { number: 0, state: 'open', labels: [] },
    ];
    const { issues, map } = await read();
    expect(map).toEqual(open);
    expect(isProvenComplete(issues)).toBe(true);
    expect(listAll).not.toHaveBeenCalled();
    // From the start of the read before, and five minutes earlier, for a local clock that is ahead.
    expect(listChanged.mock.calls).toEqual([['O', 'r', '2026-12-24T05:55:00.000Z']]);

    now += HOUR;
    changed = [];
    await read();
    expect(listChanged.mock.lastCall![2]).toBe('2026-12-24T06:55:00.000Z');
    expect(listAll).not.toHaveBeenCalled();
  });

  it.each([
    ['the count differs, as after a transfer', () => { open.delete(3); }],
    ['more changed than one page holds', () => { listChanged.mockResolvedValueOnce({ issues: [], complete: false }); }],
    ['the question for changes fails', () => { listChanged.mockRejectedValueOnce(new Error('502')); }],
    ['the count fails', () => { count.mockRejectedValueOnce(new Error('502')); }],
    ['the last full read is a day old', () => { now += 24 * HOUR; }],
    ['the clock went back', () => { now -= 2 * HOUR; }],
    ['the kept list is broken', () => { rows.set('o/r', { asOf: 1, fullAt: 1, issues: [{ number: 'x' }] }); }],
  ])('reads every page when %s', async (_name, change) => {
    change();
    expect((await read()).map).toEqual(open);
    expect(listAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['cut off', [{ number: 1, labels: [] }]],
    ['short although a number is in it twice', [{ number: 1, labels: [] }, { number: 1, labels: [] }, { number: 3, labels: [] }]],
  ])('neither keeps a list that is %s nor calls it complete', async (_name, answer) => {
    rows.clear();
    restart();
    listAll.mockResolvedValueOnce(answer);
    store.set.mockClear();
    expect(isProvenComplete((await read()).issues)).toBe(false);
    expect(store.set).not.toHaveBeenCalled();
    // So the next read starts from every page again.
    expect((await read()).map).toEqual(open);
    expect(listAll).toHaveBeenCalledTimes(2);
  });

  it('does not prove a list that an open issue fell out of while another one closed, although the count fits', async () => {
    rows.clear();
    restart();
    store.set.mockClear();
    // Three are open. #9 is on the first page and closes, the pages shift, and #2 falls out: two listed, two counted.
    open = new Map([[2, []], [3, []]]);
    listAll.mockResolvedValueOnce([{ number: 9, labels: [] }, { number: 3, labels: [] }]);
    changed = [{ number: 9, state: 'closed', labels: [] }];
    expect(isProvenComplete((await read()).issues)).toBe(false);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('takes over an issue that was opened again while the pages were read, although the count fits without it', async () => {
    rows.clear();
    restart();
    open = new Map([[2, []], [5, []]]);
    listAll.mockResolvedValueOnce([{ number: 9, labels: [] }, { number: 2, labels: [] }]);
    changed = [{ number: 9, state: 'closed', labels: [] }, { number: 5, state: 'open', labels: [] }];
    const { issues, map } = await read();
    expect(map).toEqual(open);
    expect(isProvenComplete(issues)).toBe(true);
  });

  it('reads every page each time without a store, and works with a locked one', async () => {
    setOpenIssueListStore(null);
    await read();
    await read();
    expect(listAll).toHaveBeenCalledTimes(2);
    expect(listChanged).not.toHaveBeenCalled();
    setOpenIssueListStore({ getStale: () => { throw new Error('locked'); }, set: () => { throw new Error('locked'); } });
    expect((await read()).map).toEqual(open);
  });
});
