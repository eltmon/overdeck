/**
 * PAN-6956: `orderBook.startable` in `pan flywheel status --json`
 * (`startableOrderItems`) must name exactly the rows this page labels
 * "Starts next". The same fixtures go through both.
 */
import type { OrderBookItem } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { ORDER_IN_FLIGHT_STATES, startableOrderItems } from '../../../../../../lib/orders/startable.js';
import { IN_FLIGHT_STATES } from '../../../lib/pipeline-state';
import type { DerivedIssueState } from '../../../types';
import { itemStatus, orderBookContext } from '../itemStatus';
import type { OrderBookProgressItemView, OrderBookView } from '../types';

const at = '2026-12-21T09:00:00.000Z';

function item(issue: string, overrides: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...overrides };
}

const progressItem = (issue: string, closed = false, parked = false): OrderBookProgressItemView => ({ issue, closed, parked, terminal: closed || parked });

function book(items: OrderBookItem[], progress: OrderBookProgressItemView[], overrides: Partial<OrderBookView> = {}): OrderBookView {
  return {
    id: 'book',
    name: 'Book',
    status: 'ready',
    phase: 'active',
    queuePosition: 1,
    finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' },
    items,
    createdAt: at,
    updatedAt: at,
    progress: { total: items.length, landed: progress.filter((entry) => entry.closed).length, drained: false, items: progress },
    prerequisiteTerminal: {},
    ...overrides,
  };
}

/** The ids the page labels "Starts next". */
function pageStartsNext(value: OrderBookView, states: Array<[string, DerivedIssueState['state']]>): string[] {
  const derived = Object.fromEntries(states.map(([issueId, state]) => [issueId, { issueId, state } as DerivedIssueState]));
  const context = orderBookContext(value, derived, true, () => ({ text: '', headline: '', sentence: '' }));
  return value.items
    .filter((candidate) => itemStatus(context, candidate).reason === 'Starts next')
    .map((candidate) => candidate.issue.toUpperCase())
    .sort();
}

/** The ids the status JSON lists, from the same book. */
function statusStartable(value: OrderBookView, states: Array<[string, DerivedIssueState['state']]>): string[] {
  const progressItems = value.items.map((candidate) => {
    const entry = value.progress.items?.find((row) => row.issue === candidate.issue);
    return {
      issue: candidate.issue,
      lane: candidate.lane,
      order: candidate.order,
      closed: entry?.closed ?? false,
      parked: entry?.parked ?? false,
      terminal: entry?.terminal ?? false,
      ...(entry?.merged ? { merged: true as const } : {}),
    };
  });
  return startableOrderItems({
    book: value,
    phase: value.phase,
    progress: { bookId: value.id, total: value.progress.total, landed: value.progress.landed, drained: value.progress.drained, items: progressItems },
    prerequisiteTerminal: new Map(Object.entries(value.prerequisiteTerminal ?? {}).map(([id, terminal]) => [id.toUpperCase(), terminal])),
    states: new Map(states.map(([id, state]) => [id.toUpperCase(), state])),
  }).sort();
}

function expectParity(value: OrderBookView, states: Array<[string, DerivedIssueState['state']]>, expected: string[]): void {
  expect(pageStartsNext(value, states)).toEqual(expected);
  expect(statusStartable(value, states)).toEqual(expected);
}

describe('orderBook.startable matches the page\'s "Starts next" rows (PAN-6956)', () => {
  it('uses the same in-flight states as the page', () => {
    expect([...ORDER_IN_FLIGHT_STATES].sort()).toEqual([...IN_FLIGHT_STATES].sort());
  });

  // PAN-10 landed and PAN-11 is parked, so both of their dependants may start;
  // PAN-12 waits on open PAN-13; PAN-14 waits on an open prerequisite outside
  // the book; PAN-15 waits on one outside the book that has landed.
  const items = [
    item('PAN-10', { order: 1 }),
    item('PAN-11', { order: 2 }),
    item('PAN-20', { order: 3, prereqs: ['PAN-10'] }),
    item('PAN-21', { order: 4, prereqs: ['PAN-11'] }),
    item('PAN-12', { order: 5, prereqs: ['PAN-13'] }),
    item('PAN-13', { order: 6 }),
    item('PAN-14', { order: 7, prereqs: ['PAN-99'] }),
    item('PAN-15', { order: 8, prereqs: ['PAN-98'] }),
    item('PAN-16', { order: 9, reVerify: true }),
    item('PAN-30', { lane: 'B', order: 1 }),
  ];
  const progress = [
    progressItem('PAN-10', true),
    progressItem('PAN-11', false, true),
    ...['PAN-20', 'PAN-21', 'PAN-12', 'PAN-13', 'PAN-14', 'PAN-15', 'PAN-16', 'PAN-30'].map((issue) => progressItem(issue)),
  ];
  const prerequisiteTerminal = { 'PAN-99': false, 'PAN-98': true };

  it('lists items whose prerequisites are met and leaves out the ones whose are not', () => {
    expectParity(
      book(items, progress, { prerequisiteTerminal, settings: { laneAConcurrency: 9, posture: 'open' } }),
      [],
      ['PAN-13', 'PAN-15', 'PAN-20', 'PAN-21', 'PAN-30'],
    );
  });

  it('lists the dependent of a merged prerequisite row, in the book and outside it (PAN-7353)', () => {
    const merged = [
      item('PAN-10', { order: 1 }),
      item('PAN-20', { order: 2, prereqs: ['PAN-10'] }),
      item('PAN-21', { order: 3, prereqs: ['PAN-99'] }),
    ];
    const rows = [{ ...progressItem('PAN-10'), merged: true }, progressItem('PAN-20'), progressItem('PAN-21')];
    expectParity(
      book(merged, rows, { prerequisiteTerminal: { 'PAN-99': true }, settings: { laneAConcurrency: 9, posture: 'open' } }),
      [['PAN-10', 'merged']],
      ['PAN-20', 'PAN-21'],
    );
  });

  it('lists nothing while pickup is paused', () => {
    expectParity(book(items, progress, { prerequisiteTerminal, settings: { laneAConcurrency: 9, posture: 'drain' } }), [], []);
  });

  it('lists no Lane A item while the lane is full, and leaves out the items holding it', () => {
    expectParity(
      book(items, progress, { prerequisiteTerminal, settings: { laneAConcurrency: 2, posture: 'open' } }),
      [['PAN-20', 'working'], ['PAN-13', 'in-review']],
      ['PAN-30'],
    );
  });

  it('counts a merged item as landed and lists nothing in a book that is not active', () => {
    expectParity(
      book(items, progress, { prerequisiteTerminal, settings: { laneAConcurrency: 9, posture: 'open' } }),
      [['PAN-13', 'merged'], ['PAN-30', 'ready']],
      ['PAN-15', 'PAN-20', 'PAN-21'],
    );
    expectParity(book(items, progress, { prerequisiteTerminal, phase: 'queued', queuePosition: 2 }), [], []);
  });
});
