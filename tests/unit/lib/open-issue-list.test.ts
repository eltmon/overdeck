/** PAN-7251, PAN-7442: a kept list plus the changed issues, proven by GitHub's count, instead of every page each time. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COUNT_SETTLES_MS, isProvenComplete, LABELS_READ_MS, repositoryIssues, setOpenIssueListStore } from '../../../src/lib/open-issue-list.js';
import type { MembershipAnswer, MembershipNeed } from '../../../src/lib/pipeline-membership-batch.js';
import { PIPELINE_LABELS, type ChangedIssue } from '../../../src/lib/pipeline-membership-question.js';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const rows = new Map<string, unknown>();
const store = {
  getStale: (_tracker: string, key: string) => rows.has(key) ? { data: JSON.parse(JSON.stringify(rows.get(key))) } : null,
  set: vi.fn((_tracker: string, key: string, data: unknown) => { rows.set(key, JSON.parse(JSON.stringify(data))); }),
};

/** GitHub as it is, with when each issue changed. */
let github: Map<number, ChangedIssue & { at: number }>;
let mark: string | undefined;
let uptime: number;
/** Overrides of the next answers, one each. */
let next: Array<Partial<MembershipAnswer> | Error>;
const put = (number: number, labels: string[] = [], state: 'open' | 'closed' = 'open') => {
  github.set(number, { number, labels, state, at: Date.now() });
  mark = `c${Date.now()}-${number}`;
};
const ask = vi.fn(async (_repository: string, need: MembershipNeed, _options?: { fresh?: boolean }): Promise<MembershipAnswer> => {
  const over = next.shift();
  if (over instanceof Error) throw over;
  const all = [...github.values()].map(({ at, ...issue }) => ({ at, issue }));
  const open = all.filter(({ issue }) => issue.state === 'open');
  return {
    mark, readAt: Date.now(), since: need.since, newestChange: null, openCount: open.length, merged: { heads: [], since: null },
    issues: (need.since === null ? open : all.filter(({ at }) => at >= need.since!)).map(({ issue }) => issue),
    ...(need.labelled ? { labelled: all.filter(({ issue }) => issue.labels.some((label) => PIPELINE_LABELS.includes(label))).map(({ issue }) => issue) } : {}),
    ...over,
  };
});
const read = async () => {
  const { open, phaseLabeled } = await repositoryIssues('O', 'r', { ask, mark: () => mark });
  return { proven: isProvenComplete(open), open: new Map(open.map(({ number, labels }) => [number, labels])), phase: phaseLabeled.map(({ number, state }) => [number, state]).sort() };
};
const openNow = () => new Map([...github.values()].filter(({ state }) => state === 'open').map(({ number, labels }) => [number, labels]));
const restart = () => { setOpenIssueListStore(store); ask.mockClear(); };
const needs = () => ask.mock.calls.map(([, need]) => need);
const pagesRead = () => needs().filter(({ since }) => since === null).length;

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-24T06:00:00.000Z') });
  uptime = 60;
  vi.spyOn(process, 'uptime').mockImplementation(() => uptime);
  rows.clear();
  next = [];
  github = new Map();
  put(1, ['ready']);
  put(2);
  put(3, ['in-review']);
  put(4, ['planning', 'bug'], 'closed');
  vi.advanceTimersByTime(10 * MINUTE);
  restart();
  await read();
  expect(needs()).toEqual([{ since: null, labelled: true }]);
  vi.advanceTimersByTime(HOUR);
  restart();
});
afterEach(() => {
  setOpenIssueListStore(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('repositoryIssues', () => {
  it('asks nothing while the mark stays, also after a restart', async () => {
    expect(await read()).toEqual({ proven: true, open: openNow(), phase: [[3, 'open'], [4, 'closed']] });
    expect(ask).not.toHaveBeenCalled();
  });

  it('takes over what was opened, closed, reopened and labelled, without reading every page', async () => {
    const before = Date.now();
    put(1, ['ready', 'parked']);
    put(2, [], 'closed');
    put(3, ['in-progress'], 'closed');
    put(4, ['bug']);
    put(5, ['in-planning']);
    expect(await read()).toEqual({ proven: true, open: openNow(), phase: [[3, 'closed'], [5, 'open']] });
    // From the start of the read before, and five minutes earlier, for a local clock that is ahead.
    expect(needs()).toEqual([{ since: before - HOUR - 5 * MINUTE, labelled: false }]);
    put(6);
    vi.advanceTimersByTime(HOUR);
    await read();
    expect(needs()[1]).toEqual({ since: before - 5 * MINUTE, labelled: false });
  });

  it('answers both lists of one gather with one question', async () => {
    put(5);
    const [one, two] = await Promise.all([read(), read()]);
    expect(one).toEqual(two);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('a closed issue whose count lags does not read all pages', async () => {
    put(2, [], 'closed');
    next = [{ openCount: 3 }];
    store.set.mockClear();
    expect(await read()).toMatchObject({ proven: false, open: openNow() });
    expect(store.set).not.toHaveBeenCalled();
    // The next gather asks again, from where the kept list ended.
    vi.advanceTimersByTime(5_000);
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    expect(needs()[1]).toEqual(needs()[0]);
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(pagesRead()).toBe(0);
  });

  it('reads all pages when the count still differs a minute later', async () => {
    put(2, [], 'closed');
    next = [{ openCount: 3 }, { openCount: 3 }];
    await read();
    vi.advanceTimersByTime(COUNT_SETTLES_MS - 1);
    await read();
    expect(pagesRead()).toBe(0);
    next = [{ openCount: 3 }];
    vi.advanceTimersByTime(1);
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    expect(ask.mock.calls.at(-1)).toEqual(['O/r', { since: null, labelled: true }, { fresh: true }]);
    vi.advanceTimersByTime(HOUR);
    await read();
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('an issue that moved away leaves the list', async () => {
    github.delete(1);
    put(5);
    // Nothing open can be missing from this list; it names one too many, so it is not kept.
    const first = await read();
    expect(first.proven).toBe(true);
    expect(first.open.has(1)).toBe(true);
    vi.advanceTimersByTime(COUNT_SETTLES_MS);
    expect((await read()).open).toEqual(openNow());
    expect(pagesRead()).toBe(1);
  });

  it('a renamed label is noticed within a day, and not in the first 10 minutes', async () => {
    // GitHub moves neither the mark nor the time of an issue.
    for (const issue of github.values()) issue.labels = issue.labels.map((label) => (label === 'in-review' || label === 'planning' ? 'renamed' : label));
    vi.advanceTimersByTime(LABELS_READ_MS);
    uptime = 599;
    expect((await read()).phase).toEqual([[3, 'open'], [4, 'closed']]);
    expect(ask).not.toHaveBeenCalled();
    uptime = 600;
    const { open, phase } = await read();
    expect(phase).toEqual([]);
    // The new name of a label nobody reads comes with the issue's next change.
    expect(open.get(3)).toEqual([]);
    expect(open.get(1)).toEqual(['ready']);
    expect(needs()).toEqual([{ since: expect.any(Number), labelled: true }]);
    await read();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each([['an unchanged', false], ['a changed', true]])('a record from before the update is used without reading pages, with %s mark', async (_what, changes) => {
    const { asOf, issues } = rows.get('o/r') as { asOf: number; issues: unknown };
    rows.set('o/r', { asOf, fullAt: asOf, issues });
    if (changes) put(5, ['in-progress']);
    restart();
    expect(await read()).toEqual({ proven: true, open: openNow(), phase: changes ? [[3, 'open'], [4, 'closed'], [5, 'open']] : [[3, 'open'], [4, 'closed']] });
    expect(needs()).toEqual([{ since: asOf - 5 * MINUTE, labelled: true }]);
  });

  it('does not ask for the changes again when a read that was cut off has them already, and keeps the list (PAN-7499)', async () => {
    for (let number = 100; number < 350; number += 1) put(number);
    rows.clear();
    restart();
    next = [{ hasLateChanges: true }];
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    expect(needs()).toEqual([{ since: null, labelled: true }]);
    restart();
    await read();
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks for the changes since all pages were read, and not from an answer that is there', async () => {
    rows.clear();
    restart();
    for (let number = 10; number < 140; number += 1) put(number);
    const answer = ask.getMockImplementation()!;
    ask.mockImplementationOnce(async (...args) => {
      const pages = await answer(...args);
      vi.advanceTimersByTime(8_000);
      put(10, [], 'closed');
      put(200);
      return pages;
    });
    const started = Date.now();
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    expect(ask.mock.calls[1]).toEqual(['O/r', { since: started - 5 * MINUTE, labelled: false }, { fresh: true }]);
  });

  it('neither proves nor keeps a list that lacks an open issue', async () => {
    rows.clear();
    restart();
    store.set.mockClear();
    next = [{ issues: [{ number: 1, state: 'open', labels: [] }] }];
    expect((await read()).proven).toBe(false);
    expect(store.set).not.toHaveBeenCalled();
    expect((await read()).open).toEqual(openNow());
  });

  it.each([
    ['the clock went back', () => { vi.setSystemTime(Date.now() - 2 * HOUR); put(5); }],
    ['the kept list is broken', () => { rows.set('o/r', { asOf: 1, issues: [{ number: 'x' }] }); }],
  ])('reads all open issues when %s', async (_what, change) => {
    change();
    expect((await read()).open).toEqual(openNow());
    expect(pagesRead()).toBe(1);
  });

  it('is unknown when GitHub does not answer, and starts from the same list the next time', async () => {
    put(2, [], 'closed');
    next = [new Error('HTTP 502')];
    await expect(read()).rejects.toThrow('502');
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    expect(needs()[1]).toEqual(needs()[0]);
  });

  it('works without a mark and without a store, or with a locked one', async () => {
    mark = undefined;
    setOpenIssueListStore(null);
    expect(await read()).toMatchObject({ proven: true, open: openNow(), phase: [[3, 'open'], [4, 'closed']] });
    put(2, [], 'closed');
    mark = undefined;
    expect(await read()).toMatchObject({ proven: true, open: openNow() });
    // Nobody says that nothing changed, so it is asked every time.
    expect(ask).toHaveBeenCalledTimes(2);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setOpenIssueListStore({ getStale: () => { throw new Error('locked'); }, set: () => { throw new Error('locked'); } });
    expect((await read()).open).toEqual(openNow());
  });
});
