/** PAN-7734 WI-3: which group a book stands in, and which one the page opens first. */
import { describe, expect, it } from 'vitest';
import type { DerivedIssueState } from '../../../types';
import { defaultRow, finishedRule, groupRows, isFinishedBook } from '../bookRows';
import type { BookListRow, OrderBookPhase } from '../types';

const block = { blocks: [{ code: 'issue-abandoned', issue: 'PAN-1', message: 'm' }], warns: [] };

/** A book with two issues, `landed` of them closed. */
function row(id: string, phase: OrderBookPhase, landed = 0, extra: Partial<BookListRow> = {}): BookListRow {
  const issues = [`PAN-${id}1`, `PAN-${id}2`];
  return {
    id, name: id, phase, queuePosition: null, finished: landed === 2,
    items: issues.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: '', addedBy: 'operator' })),
    progress: { total: 2, landed, drained: false, items: issues.map((issue, index) => ({ issue, closed: index < landed, parked: false, terminal: index < landed })) },
    ...extra,
  } as BookListRow;
}
const isFinished = finishedRule({});
const groups = (rows: BookListRow[], all = false) => Object.fromEntries(
  Object.entries(groupRows(rows, all, isFinished)).map(([name, list]) => [name, (list as BookListRow[]).map(({ id }) => id)]));

describe('isFinishedBook', () => {
  const work = (total: number, remaining: number) => ({ total, landed: total - remaining, parked: 0, abandoned: 0, remaining });
  it.each<[string, BookListRow, ReturnType<typeof work>, boolean]>([
    ['a draft with nothing left', row('a', 'draft'), work(2, 0), true],
    ['a draft with something left', row('a', 'draft', 2), work(2, 1), false],
    ['an empty draft', row('a', 'draft', 2), work(0, 0), false],
    ['a draft with a problem', row('a', 'draft', 2, { validation: block }), work(2, 0), false],
    ['a finished queued book', row('a', 'queued', 2), work(2, 0), true],
    ['a queued book the server does not call finished', row('a', 'queued'), work(2, 0), false],
    ['the active book', row('a', 'active', 2), work(2, 0), false],
    ['an archived book', row('a', 'archived', 2), work(2, 0), false],
  ])('%s', (_name, book, counted, expected) => {
    expect(isFinishedBook(book, counted)).toBe(expected);
  });
});

describe('groupRows', () => {
  it.each([false, true])('has a finished draft and a finished queued book in one group and in no other (all projects: %s)', (all) => {
    const rows = [row('a', 'active', 2), row('b', 'queued', 2), row('c', 'queued'), row('d', 'draft', 2), row('e', 'draft'), row('f', 'archived', 2)];
    expect(groups(rows, all)).toEqual({ active: ['a'], queued: ['c'], drafts: ['e'], finished: ['b', 'd'], archived: ['f'] });
  });

  it('counts an issue that is merged and still open in the tracker', () => {
    const live = finishedRule({ 'PAN-A2': { issueId: 'PAN-A2', state: 'merged' } as DerivedIssueState });
    expect(groupRows([row('A', 'draft', 1)], false, live).finished).toHaveLength(1);
  });
});

describe('defaultRow', () => {
  it('opens a finished book only when nothing else is there, and an archived one never', () => {
    const rows = [row('f', 'archived', 2), row('d', 'draft', 2), row('e', 'draft'), row('c', 'queued'), row('a', 'active')];
    const opened: Array<string | undefined> = [];
    for (let count = rows.length; count > 0; count -= 1) opened.push(defaultRow(rows.slice(0, count), false, isFinished)?.id);
    expect(opened).toEqual(['a', 'c', 'e', 'd', undefined]);
  });
});
